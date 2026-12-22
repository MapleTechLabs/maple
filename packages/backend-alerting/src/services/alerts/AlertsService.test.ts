// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
// BOUNDARY: Test doubles preserve opaque values so the consuming boundary can be exercised.
import { AlertValidationError, WebhookAlertDestinationConfig } from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	Layer,
	Cause,
	Duration,
	Effect,
	Exit,
	Schema,
	Array as Arr,
	String as Str,
	DateTime,
	Option,
} from "effect"
import { TestClock } from "effect/testing"

import { AlertRuleUpsertRequest, OrgId, UserId } from "@maple/domain/http"
import { AlertIncidentAckService } from "./AlertIncidentAckService"
import { interleaveAlertRulesByOrg } from "./AlertsService"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import {
	type AlertServices,
	getError,
	emptyWarehouseRows,
	tracesRow,
	makeWarehouseStub,
	DEFAULT_CLOCK_EPOCH_MS,
	makeLayer,
	asOrgId,
	asUserId,
	adminGrants,
	createWebhookDestination,
	createErrorRateRule,
	okFetch,
	insertDeliveryEventRow,
	makeUuidSequence,
	alertServices,
} from "./alerts-service-test-support"
import { aroundWarehouseQueries } from "./alerts-warehouse-test-support"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

describe("interleaveAlertRulesByOrg", () => {
	it("round-robins organizations while preserving per-org order", () => {
		const rows = [
			{ orgId: "a", id: "a1" },
			{ orgId: "a", id: "a2" },
			{ orgId: "a", id: "a3" },
			{ orgId: "b", id: "b1" },
			{ orgId: "b", id: "b2" },
			{ orgId: "c", id: "c1" },
		]
		assert.deepStrictEqual(
			Arr.map(interleaveAlertRulesByOrg(rows), (row) => row.id),
			["a1", "b1", "c1", "a2", "b2", "a3"],
		)
	})
})

describe("AlertsService", () => {
	it.effect("caps active alert rules per organization", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const orgId = asOrgId("org_active_rule_cap")
			const userId = asUserId("user_active_rule_cap")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const createRule = (index: number) =>
				alerts.createRule(
					orgId,
					userId,
					adminGrants,
					new AlertRuleUpsertRequest({
						name: `Capped rule ${index}`,
						severity: "warning",
						enabled: true,
						signalType: "error_rate",
						comparator: "gt",
						threshold: 5,
						windowMinutes: 5,
						destinationIds: [destination.id],
					}),
				)
			yield* Effect.forEach(
				Array.from({ length: 99 }, (_, index) => index),
				createRule,
				{ concurrency: 1, discard: true },
			)

			const exits = yield* Effect.all(
				[createRule(99).pipe(Effect.exit), createRule(100).pipe(Effect.exit)],
				{
					concurrency: "unbounded",
				},
			)
			assert.strictEqual(Arr.filter(exits, Exit.isSuccess).length, 1)
			assert.strictEqual(Arr.filter(exits, Exit.isFailure).length, 1)
			const error = getError(Option.getOrUndefined(Arr.findFirst(exits, Exit.isFailure))!)
			assert.instanceOf(error, AlertValidationError)
			assert.include(error.message, "at most 100 active alert rules")
			const rules = yield* alerts.listRules(orgId)
			assert.lengthOf(
				Arr.filter(rules.rules, (rule) => rule.enabled),
				100,
			)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub({}), { fetch: okFetch })))
	})

	it.effect("never opens an incident whose trigger delivery could not be queued", () => {
		const testDb = createTestDb(trackedDbs)
		const state = {
			tracesAggregateRows: [
				tracesRow({
					count: 200,
					avgDuration: 40,
					p50Duration: 20,
					p95Duration: 120,
					p99Duration: 240,
					errorRate: 10,
					satisfiedCount: 180,
					toleratingCount: 10,
					apdexScore: 0.925,
				}),
			],
		}
		const requests: Array<string> = []
		const fetchImpl = (async (input: RequestInfo | URL) => {
			requests.push(String(input instanceof Request ? input.url : input))
			return new Response("ok", { status: 200 })
		}) as typeof fetch
		const sql = (statement: string) => Effect.promise(() => executeSql(testDb, statement))

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_alerts_outbox")
			const userId = asUserId("user_alerts_outbox")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* alerts.runSchedulerTick()

			// The tick that opens the incident cannot queue its delivery.
			yield* sql(
				"CREATE FUNCTION refuse_delivery() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'delivery insert refused'; END $$ LANGUAGE plpgsql",
			)
			yield* sql(
				"CREATE TRIGGER refuse_delivery BEFORE INSERT ON alert_delivery_events FOR EACH ROW EXECUTE FUNCTION refuse_delivery()",
			)
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()
			assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 0)

			yield* sql("DROP TRIGGER refuse_delivery ON alert_delivery_events")
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()

			const incidents = yield* alerts.listIncidents(orgId)
			const events = yield* alerts.listDeliveryEvents(orgId)
			assert.strictEqual(incidents.incidents[0]?.status, "open")
			assert.deepStrictEqual(
				Arr.map(events.events, (event) => [event.eventType, event.status]),
				[["trigger", "success"]],
			)
			assert.deepStrictEqual(requests, ["https://example.com/maple-alerts"])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: fetchImpl })))
	})

	it.effect("a rule disabled while a tick evaluates it neither opens an incident nor pages", () => {
		const testDb = createTestDb(trackedDbs)
		const base = makeWarehouseStub({
			tracesAggregateRows: [
				tracesRow({
					count: 200,
					avgDuration: 40,
					p50Duration: 20,
					p95Duration: 120,
					p99Duration: 240,
					errorRate: 10,
					satisfiedCount: 180,
					toleratingCount: 10,
					apdexScore: 0.925,
				}),
			],
		})
		// Runs before the next warehouse read, once; set when the edit should land.
		let beforeQuery: Effect.Effect<void> = Effect.void
		const hooked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
			Effect.suspend(() => {
				const hook = beforeQuery
				beforeQuery = Effect.void
				return Effect.andThen(hook, effect)
			})
		const stub = aroundWarehouseQueries(base, (_call, effect) => hooked(effect))
		const requests: Array<string> = []
		const fetchImpl = (async (input: RequestInfo | URL) => {
			requests.push(String(input instanceof Request ? input.url : input))
			return new Response("ok", { status: 200 })
		}) as typeof fetch

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_alerts_edit_fence")
			const userId = asUserId("user_alerts_edit_fence")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* alerts.runSchedulerTick()

			// The tick that would open the incident reads the warehouse after
			// claiming the rule; the rule is disabled in between. The claim is then
			// put back at this tick's time, as a tick still holding the pre-edit
			// snapshot would when it claims the rule afresh.
			const tickAt = DEFAULT_CLOCK_EPOCH_MS + 60_000
			beforeQuery = alerts
				.updateRule(
					orgId,
					userId,
					adminGrants,
					rule.id,
					new AlertRuleUpsertRequest({
						name: rule.name,
						severity: "critical",
						enabled: false,
						serviceNames: ["checkout"],
						signalType: "error_rate",
						comparator: "gt",
						threshold: 5,
						windowMinutes: 5,
						minimumSampleCount: 10,
						consecutiveBreachesRequired: 2,
						consecutiveHealthyRequired: 2,
						renotifyIntervalMinutes: 30,
						destinationIds: [destination.id],
					}),
				)
				.pipe(
					Effect.orDie,
					Effect.andThen(
						Effect.promise(() =>
							executeSql(
								testDb,
								"insert into alert_rule_claims (rule_id, org_id, last_scheduled_at) values ($1, $2, $3) on conflict (rule_id) do update set last_scheduled_at = excluded.last_scheduled_at",
								[rule.id, orgId, DateTime.formatIso(DateTime.makeUnsafe(tickAt))],
							),
						),
					),
					Effect.asVoid,
				)
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()

			assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 0)
			assert.lengthOf((yield* alerts.listDeliveryEvents(orgId)).events, 0)
			assert.deepStrictEqual(requests, [])
		}).pipe(Effect.provide(makeLayer(testDb, stub, { fetch: fetchImpl })))
	})

	it.effect("lowers the environment scope into a built-in signal's compiled plan", () => {
		const testDb = createTestDb(trackedDbs)

		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const orgId = asOrgId("org_env_scope")
			const userId = asUserId("user_env_scope")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "Checkout error rate (prod)",
					severity: "critical",
					serviceNames: ["checkout"],
					// Duplicates and whitespace are normalized away on write.
					environments: ["production", " staging ", "production"],
					signalType: "error_rate",
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					destinationIds: [destination.id],
				}),
			)

			const row = yield* Effect.promise(() =>
				queryFirstRow<{ querySpecJson: unknown; environmentsJson: unknown }>(
					testDb,
					`select query_spec_json as "querySpecJson", environments_json as "environmentsJson"
					 from alert_rules limit 1`,
				),
			)

			assert.deepStrictEqual(row?.environmentsJson, ["production", "staging"])
			const spec = row?.querySpecJson as { filters: { environments: ReadonlyArray<string> } }
			assert.deepStrictEqual(spec.filters.environments, ["production", "staging"])

			const rules = yield* alerts.listRules(orgId)
			assert.deepStrictEqual([...(rules.rules[0]?.environments ?? [])], ["production", "staging"])
		}).pipe(
			Effect.provide(makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }))),
		)
	})

	it.effect("drops the environment scope for builder_query rules", () => {
		const testDb = createTestDb(trackedDbs)

		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const orgId = asOrgId("org_env_builder")
			const userId = asUserId("user_env_builder")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			// A builder_query draft already expresses environment in its where clause;
			// a second rule-level predicate would silently AND onto the user's query.
			const rule = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "Custom query",
					severity: "warning",
					environments: ["production"],
					signalType: "builder_query",
					queryBuilderDraft: {
						id: "alert-query",
						name: "A",
						dataSource: "traces",
						aggregation: "count",
						whereClause: "",
						groupBy: [],
					},
					comparator: "gt",
					threshold: 10,
					windowMinutes: 5,
					destinationIds: [destination.id],
				}),
			)

			assert.deepStrictEqual([...rule.environments], [])
		}).pipe(
			Effect.provide(makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }))),
		)
	})

	describe("severity tiers", () => {
		const errorRateRows = (errorRate: number) => [
			tracesRow({
				count: 200,
				avgDuration: 40,
				p50Duration: 20,
				p95Duration: 120,
				p99Duration: 240,
				errorRate,
				satisfiedCount: 180,
				toleratingCount: 10,
				apdexScore: 0.925,
			}),
		]

		const createTieredSetup = (alerts: AlertServices, orgId: OrgId, userId: UserId) =>
			Effect.gen(function* () {
				const warnHook = yield* alerts.createDestination(
					orgId,
					userId,
					adminGrants,
					new WebhookAlertDestinationConfig({
						type: "webhook",
						name: "Team channel",
						enabled: true,
						url: "https://example.com/warn",
						signingSecret: "warn-secret",
					}),
				)
				const pageHook = yield* alerts.createDestination(
					orgId,
					userId,
					adminGrants,
					new WebhookAlertDestinationConfig({
						type: "webhook",
						name: "Pager",
						enabled: true,
						url: "https://example.com/page",
						signingSecret: "page-secret",
					}),
				)
				const rule = yield* alerts.createRule(
					orgId,
					userId,
					adminGrants,
					new AlertRuleUpsertRequest({
						name: "Checkout error rate tiers",
						enabled: true,
						serviceNames: ["checkout"],
						signalType: "error_rate",
						comparator: "gt",
						thresholds: [
							{
								severity: "critical",
								value: 20,
								upper: null,
								recoveryValue: null,
								destinationIds: [pageHook.id],
							},
							{
								severity: "warning",
								value: 5,
								upper: null,
								recoveryValue: null,
								destinationIds: [warnHook.id],
							},
						],
						windowMinutes: 5,
						minimumSampleCount: 10,
						consecutiveBreachesRequired: 2,
						consecutiveHealthyRequired: 2,
						renotifyIntervalMinutes: 30,
					}),
				)
				return { warnHook, pageHook, rule }
			})

		const recordingFetch = (requests: Array<string>) =>
			(async (input: RequestInfo | URL, init?: RequestInit) => {
				requests.push(
					`${new Headers(init?.headers).get("x-maple-event-type")} ${String(input instanceof Request ? input.url : input)}`,
				)
				return new Response("ok", { status: 200 })
			}) as typeof fetch

		it.effect(
			"orders the promotion after the acknowledgement it clears when the clock rolls back",
			() => {
				const testDb = createTestDb(trackedDbs)
				const state = { tracesAggregateRows: errorRateRows(10) }
				const layer = Layer.merge(
					makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch([]) }),
					AlertIncidentAckService.layer.pipe(Layer.provide(testDb.layer)),
				)
				return Effect.gen(function* () {
					const alerts = yield* alertServices
					const acks = yield* AlertIncidentAckService
					const orgId = asOrgId("org_clear_history")
					const userId = asUserId("user_clear_history")
					yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
					yield* createTieredSetup(alerts, orgId, userId)
					yield* alerts.runSchedulerTick()
					yield* TestClock.adjust(Duration.minutes(1))
					yield* alerts.runSchedulerTick()
					const [incident] = (yield* alerts.listIncidents(orgId)).incidents
					if (!incident) return yield* Effect.die("expected a warning incident")
					yield* TestClock.adjust(Duration.minutes(5))
					yield* acks.acknowledge(orgId, incident.id, { userId, name: "Dana", source: "web" })
					state.tracesAggregateRows = errorRateRows(30)
					yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS + 120000)
					yield* alerts.runSchedulerTick()
					yield* TestClock.adjust(Duration.minutes(1))
					yield* alerts.runSchedulerTick()
					const events = yield* acks.listEvents(orgId, incident.id)
					assert.deepStrictEqual(
						Arr.map(events, (event) => event.type),
						["acknowledged", "ack_cleared"],
					)
					assert.isTrue(events[1]!.createdAt > events[0]!.createdAt)
				}).pipe(Effect.provide(layer))
			},
		)

		it.effect("reminds only the current tier after a de-escalation", () => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(30) as ReadonlyArray<Record<string, unknown>> }
			const requests: Array<string> = []
			const tick = (alerts: AlertServices, minutes = 1) =>
				Effect.gen(function* () {
					yield* TestClock.adjust(Duration.minutes(minutes))
					yield* alerts.runSchedulerTick()
				})

			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_tiers_remind")
				yield* createTieredSetup(alerts, orgId, asUserId("user_tiers_remind"))

				yield* alerts.runSchedulerTick()
				yield* tick(alerts)
				assert.strictEqual((yield* alerts.listIncidents(orgId)).incidents[0]?.severity, "critical")

				state.tracesAggregateRows = errorRateRows(10)
				yield* tick(alerts)
				yield* tick(alerts)
				const deescalated = (yield* alerts.listIncidents(orgId)).incidents[0]
				assert.strictEqual(deescalated?.severity, "warning")
				assert.strictEqual(deescalated?.peakSeverity, "critical")
				// The pager that heard the critical hears it calm down.
				assert.sameMembers(requests.slice(2), [
					"renotify https://example.com/warn",
					"renotify https://example.com/page",
				])

				yield* tick(alerts, 31)
				assert.deepStrictEqual(requests.slice(4), ["renotify https://example.com/warn"])
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) }),
				),
			)
		})

		it.effect(
			"an acknowledged incident de-escalates quietly and escalates loudly, clearing the ack once",
			() => {
				const testDb = createTestDb(trackedDbs)
				const state = {
					tracesAggregateRows: errorRateRows(30) as ReadonlyArray<Record<string, unknown>>,
				}
				const requests: Array<string> = []
				const tick = (alerts: AlertServices) =>
					Effect.gen(function* () {
						yield* TestClock.adjust(Duration.minutes(1))
						yield* alerts.runSchedulerTick()
					})
				const acknowledge = (orgId: OrgId) =>
					Effect.promise(() =>
						executeSql(
							testDb,
							`update alert_incidents set acknowledged_at = now(), acknowledged_by_name = 'Dana',
						   acknowledged_via = 'web' where org_id = $1`,
							[orgId],
						),
					)
				const ackEvents = (orgId: OrgId) =>
					Effect.promise(() =>
						testDb.pglite.query<{ type: string }>(
							"select type from alert_incident_events where org_id = $1 order by created_at",
							[orgId],
						),
					).pipe(Effect.map((result) => Arr.map(result.rows, (row) => row.type)))

				return Effect.gen(function* () {
					yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
					const alerts = yield* alertServices
					const orgId = asOrgId("org_tiers_ack")
					yield* createTieredSetup(alerts, orgId, asUserId("user_tiers_ack"))

					yield* alerts.runSchedulerTick()
					yield* tick(alerts)
					const opened = (yield* alerts.listIncidents(orgId)).incidents[0]
					assert.strictEqual(opened?.severity, "critical")
					yield* acknowledge(orgId)

					// Down to warning while acknowledged: no notice, the reminder clock stays where it was.
					state.tracesAggregateRows = errorRateRows(10)
					yield* tick(alerts)
					yield* tick(alerts)
					const quiet = (yield* alerts.listIncidents(orgId)).incidents[0]
					assert.strictEqual(quiet?.severity, "warning")
					assert.strictEqual(quiet?.lastNotifiedAt, opened?.lastNotifiedAt)
					assert.isNotNull(quiet?.acknowledgedAt)
					assert.lengthOf(requests, 2)

					// Back to critical: it pages despite the ack, and the ack is cleared with one event.
					state.tracesAggregateRows = errorRateRows(30)
					yield* tick(alerts)
					yield* tick(alerts)
					const escalated = (yield* alerts.listIncidents(orgId)).incidents[0]
					assert.strictEqual(escalated?.severity, "critical")
					assert.isNull(escalated?.acknowledgedAt)
					assert.isNull(escalated?.acknowledgedByName)
					assert.sameMembers(requests.slice(2), [
						"trigger https://example.com/warn",
						"trigger https://example.com/page",
					])
					assert.deepStrictEqual(yield* ackEvents(orgId), ["ack_cleared"])

					// An escalation with no ack standing writes no event.
					state.tracesAggregateRows = errorRateRows(10)
					yield* tick(alerts)
					yield* tick(alerts)
					state.tracesAggregateRows = errorRateRows(30)
					yield* tick(alerts)
					yield* tick(alerts)
					assert.deepStrictEqual(yield* ackEvents(orgId), ["ack_cleared"])
				}).pipe(
					Effect.provide(
						makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) }),
					),
				)
			},
		)

		it.effect("resolves a warning incident ended by a rule edit without paging", () => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(10) as ReadonlyArray<Record<string, unknown>> }
			const requests: Array<string> = []

			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_tiers_edit")
				const userId = asUserId("user_tiers_edit")
				const { rule } = yield* createTieredSetup(alerts, orgId, userId)

				yield* alerts.runSchedulerTick()
				yield* TestClock.adjust(Duration.minutes(1))
				yield* alerts.runSchedulerTick()
				assert.deepStrictEqual(requests, ["trigger https://example.com/warn"])

				yield* alerts.updateRule(
					orgId,
					userId,
					adminGrants,
					rule.id,
					new AlertRuleUpsertRequest({
						name: rule.name,
						enabled: false,
						serviceNames: [...rule.serviceNames],
						signalType: rule.signalType,
						comparator: rule.comparator,
						thresholds: rule.thresholds,
						windowMinutes: rule.windowMinutes,
						minimumSampleCount: rule.minimumSampleCount,
						consecutiveBreachesRequired: rule.consecutiveBreachesRequired,
						consecutiveHealthyRequired: rule.consecutiveHealthyRequired,
						renotifyIntervalMinutes: rule.renotifyIntervalMinutes,
					}),
				)
				yield* TestClock.adjust(Duration.minutes(1))
				yield* alerts.runSchedulerTick()
				assert.strictEqual((yield* alerts.listIncidents(orgId)).incidents[0]?.status, "resolved")
				assert.deepStrictEqual(requests.slice(1), ["resolve https://example.com/warn"])
				const resolves = yield* Effect.promise(() =>
					testDb.pglite.query<{ detail: string }>(
						"SELECT payload_json -> 'observed' ->> 'detail' AS detail FROM alert_delivery_events WHERE event_type = 'resolve'",
					),
				)
				assert.deepStrictEqual(resolves.rows, [{ detail: "Resolved by a change to the alert" }])
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) }),
				),
			)
		})

		it.effect("resolves to the remaining tier after the incident's tier is removed", () => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(10) as ReadonlyArray<Record<string, unknown>> }
			const requests: Array<string> = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_tiers_removed")
				const userId = asUserId("user_tiers_removed")
				const { rule, pageHook } = yield* createTieredSetup(alerts, orgId, userId)
				const tick = Effect.gen(function* () {
					yield* TestClock.adjust(Duration.minutes(1))
					yield* alerts.runSchedulerTick()
				})

				yield* alerts.runSchedulerTick()
				yield* tick
				assert.deepStrictEqual(requests, ["trigger https://example.com/warn"])

				yield* alerts.updateRule(
					orgId,
					userId,
					adminGrants,
					rule.id,
					new AlertRuleUpsertRequest({
						name: rule.name,
						serviceNames: [...rule.serviceNames],
						signalType: rule.signalType,
						comparator: rule.comparator,
						thresholds: [
							{
								severity: "critical",
								value: 20,
								upper: null,
								recoveryValue: null,
								destinationIds: [pageHook.id],
							},
						],
						windowMinutes: rule.windowMinutes,
						minimumSampleCount: rule.minimumSampleCount,
						consecutiveBreachesRequired: rule.consecutiveBreachesRequired,
						consecutiveHealthyRequired: rule.consecutiveHealthyRequired,
						renotifyIntervalMinutes: rule.renotifyIntervalMinutes,
					}),
				)
				state.tracesAggregateRows = errorRateRows(0.5)
				yield* tick
				yield* tick
				assert.strictEqual((yield* alerts.listIncidents(orgId)).incidents[0]?.status, "resolved")
				// The remaining tier's pager, and the webhook that heard the trigger.
				assert.sameMembers(requests.slice(1), [
					"resolve https://example.com/page",
					"resolve https://example.com/warn",
				])
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) }),
				),
			)
		})

		it.effect("resolves to a destination an edit removed after it was paged", () => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(30) as ReadonlyArray<Record<string, unknown>> }
			const requests: Array<string> = []

			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_tiers_removed_dest")
				const userId = asUserId("user_tiers_removed_dest")
				const { rule, warnHook } = yield* createTieredSetup(alerts, orgId, userId)

				yield* alerts.runSchedulerTick()
				yield* TestClock.adjust(Duration.minutes(1))
				yield* alerts.runSchedulerTick()
				assert.sameMembers(requests, [
					"trigger https://example.com/warn",
					"trigger https://example.com/page",
				])

				// Same condition, but the critical tier no longer pages the pager.
				yield* alerts.updateRule(
					orgId,
					userId,
					adminGrants,
					rule.id,
					new AlertRuleUpsertRequest({
						name: rule.name,
						enabled: true,
						serviceNames: [...rule.serviceNames],
						signalType: rule.signalType,
						comparator: rule.comparator,
						thresholds: [
							Option.getOrThrow(Arr.get(rule.thresholds, 0)),
							{
								...Option.getOrThrow(Arr.get(rule.thresholds, 1)),
								destinationIds: [warnHook.id],
							},
						],
						windowMinutes: rule.windowMinutes,
						minimumSampleCount: rule.minimumSampleCount,
						consecutiveBreachesRequired: rule.consecutiveBreachesRequired,
						consecutiveHealthyRequired: rule.consecutiveHealthyRequired,
						renotifyIntervalMinutes: rule.renotifyIntervalMinutes,
					}),
				)

				state.tracesAggregateRows = errorRateRows(0.5)
				yield* TestClock.adjust(Duration.minutes(1))
				yield* alerts.runSchedulerTick()
				yield* TestClock.adjust(Duration.minutes(1))
				yield* alerts.runSchedulerTick()
				assert.strictEqual((yield* alerts.listIncidents(orgId)).incidents[0]?.status, "resolved")
				assert.include(requests, "resolve https://example.com/page")
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) }),
				),
			)
		})

		it.effect("keeps counting ticks across an edit that leaves the condition alone", () => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(10) as ReadonlyArray<Record<string, unknown>> }
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_tiers_rename")
				const userId = asUserId("user_tiers_rename")
				const { rule } = yield* createTieredSetup(alerts, orgId, userId)

				yield* alerts.runSchedulerTick()
				yield* alerts.updateRule(
					orgId,
					userId,
					adminGrants,
					rule.id,
					new AlertRuleUpsertRequest({
						name: "Renamed",
						serviceNames: [...rule.serviceNames],
						signalType: rule.signalType,
						comparator: rule.comparator,
						thresholds: rule.thresholds,
						windowMinutes: rule.windowMinutes,
						minimumSampleCount: rule.minimumSampleCount,
						consecutiveBreachesRequired: rule.consecutiveBreachesRequired,
						consecutiveHealthyRequired: rule.consecutiveHealthyRequired,
						renotifyIntervalMinutes: rule.renotifyIntervalMinutes,
					}),
				)
				yield* TestClock.adjust(Duration.minutes(1))
				yield* alerts.runSchedulerTick()
				// The breach before the rename still counts: two in a row open the incident.
				assert.strictEqual((yield* alerts.listIncidents(orgId)).incidents[0]?.severity, "warning")
			}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
		})

		it.effect("does not count ticks judged against an edited threshold", () => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(10) as ReadonlyArray<Record<string, unknown>> }
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_tiers_edit_history")
				const userId = asUserId("user_tiers_edit_history")
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const request = (value: number) =>
					new AlertRuleUpsertRequest({
						name: "Two of five",
						serviceNames: ["checkout"],
						signalType: "error_rate",
						comparator: "gt",
						thresholds: [
							{
								severity: "warning",
								value,
								upper: null,
								recoveryValue: null,
								destinationIds: [destination.id],
							},
						],
						windowMinutes: 5,
						minimumSampleCount: 10,
						consecutiveBreachesRequired: 2,
						breachesOutOf: 5,
					})
				const rule = yield* alerts.createRule(orgId, userId, adminGrants, request(5))
				const tick = Effect.gen(function* () {
					yield* TestClock.adjust(Duration.minutes(1))
					yield* alerts.runSchedulerTick()
				})

				// One breach, then a healthy tick, both against the old threshold of 5.
				yield* alerts.runSchedulerTick()
				state.tracesAggregateRows = errorRateRows(1)
				yield* tick
				yield* alerts.updateRule(orgId, userId, adminGrants, rule.id, request(15))

				// A single breach of the new threshold is one of five, not two.
				state.tracesAggregateRows = errorRateRows(30)
				yield* tick
				assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 0)
				yield* tick
				assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 1)
			}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
		})

		it.effect("rejects a critical threshold that is not worse than the warning one", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const alerts = yield* alertServices
				const orgId = asOrgId("org_tiers_invalid")
				const userId = asUserId("user_tiers_invalid")
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const exit = yield* alerts
					.createRule(
						orgId,
						userId,
						adminGrants,
						new AlertRuleUpsertRequest({
							name: "Inverted tiers",
							signalType: "error_rate",
							comparator: "gt",
							thresholds: [
								{
									severity: "warning",
									value: 20,
									upper: null,
									recoveryValue: 25,
									destinationIds: [destination.id],
								},
								{
									severity: "critical",
									value: 5,
									upper: null,
									recoveryValue: null,
									destinationIds: [destination.id],
								},
							],
							windowMinutes: 5,
						}),
					)
					.pipe(Effect.exit)
				assert.isTrue(Exit.isFailure(exit))
				const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null
				assert.instanceOf(error, AlertValidationError)
				assert.includeMembers(Schema.is(AlertValidationError)(error) ? [...error.details] : [], [
					"the critical threshold must be worse than the warning threshold",
					"thresholds[0].recoveryValue must be on the healthy side of thresholds[0].value",
				])
			}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: [] }))))
		})
	})

	/**
	 * A `retry: "never"` failure is not retried for its own delivery, but before
	 * this nothing bounded the DESTINATION: a webhook whose provider answers 400
	 * forever kept receiving every new incident, failing, and losing the alert
	 * silently (observed in prod as a flat ~4/hr `AlertDeliveryRejectedError`).
	 */
	describe("destination auto-disable on repeated terminal failures", () => {
		const seedDeliveryFor = (
			testDb: TestDb,
			orgId: string,
			ruleId: string,
			destinationId: string,
			scheduledAt: number,
			n: number,
		) =>
			Effect.promise(() =>
				insertDeliveryEventRow(testDb, {
					id: `00000000-0000-4000-8000-00000000020${n}`,
					orgId,
					incidentId: null,
					ruleId,
					destinationId,
					deliveryKey: `dead-destination-${n}`,
					eventType: "test",
					attemptNumber: 1,
					status: "queued",
					scheduledAt,
					payloadJson: JSON.stringify({
						eventType: "test",
						incidentId: null,
						incidentStatus: "resolved",
						dedupeKey: `dead-destination-${n}`,
						observed: { value: 0, sampleCount: 0 },
					}),
				}),
			)

		/** Break the rule's stored query so the tick's evaluation half queues nothing of its own. */
		const breakRuleQuery = (testDb: TestDb, ruleId: string) =>
			Effect.promise(() =>
				executeSql(testDb, "update alert_rules set query_spec_json = $1::jsonb where id = $2", [
					"{}",
					ruleId,
				]),
			)

		const readDestinationHealth = (testDb: TestDb, destinationId: string) =>
			Effect.promise(() =>
				queryFirstRow<{
					enabled: boolean
					consecutiveFailures: number
					disabledAt: Date | null
					disabledReason: string | null
				}>(
					testDb,
					`select enabled,
					        consecutive_failures as "consecutiveFailures",
					        disabled_at as "disabledAt",
					        disabled_reason as "disabledReason"
					 from alert_destinations where id = $1`,
					[destinationId],
				),
			)

		it.effect("never sends a delivery row to a destination of another org", () => {
			const fixedTime = 1_710_000_225_000
			const testDb = createTestDb(trackedDbs)
			let requestCount = 0
			const countingFetch = (async () => {
				requestCount += 1
				return new Response("", { status: 400, headers: { "content-type": "application/json" } })
			}) as typeof fetch

			return Effect.gen(function* () {
				yield* TestClock.setTime(fixedTime)
				const alerts = yield* alertServices
				const victimOrg = asOrgId("org_drain_victim")
				const victimUser = asUserId("user_drain_victim")
				const victimDestination = yield* createWebhookDestination(alerts, victimOrg, victimUser)
				const otherOrg = asOrgId("org_drain_other")
				const otherUser = asUserId("user_drain_other")
				const otherDestination = yield* createWebhookDestination(alerts, otherOrg, otherUser)
				const otherRule = yield* createErrorRateRule(alerts, otherOrg, otherUser, otherDestination.id)
				yield* breakRuleQuery(testDb, otherRule.id)

				// A row of one org naming the other org's destination: no writer produces one, and the
				// drain loads destinations by id alone.
				yield* seedDeliveryFor(testDb, otherOrg, otherRule.id, victimDestination.id, fixedTime - 1, 1)
				yield* alerts.runSchedulerTick()

				assert.strictEqual(requestCount, 0)
				const events = yield* alerts.listDeliveryEvents(otherOrg)
				const refused = Option.getOrUndefined(
					Arr.findFirst(
						events.events,
						(event: { deliveryKey: string }) => event.deliveryKey === "dead-destination-1",
					),
				)
				assert.strictEqual(refused?.status, "failed")
				assert.strictEqual(refused?.errorMessage, "Destination not found")
				// The failure is not counted against the destination it was aimed at.
				const health = yield* readDestinationHealth(testDb, victimDestination.id)
				assert.strictEqual(health?.enabled, true)
				assert.strictEqual(health?.consecutiveFailures, 0)
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
						fetch: countingFetch,
					}),
				),
			)
		})

		it.effect("never disables a destination over Maple's own delivery faults", () => {
			const fixedTime = 1_710_000_250_000
			const testDb = createTestDb(trackedDbs)
			let requestCount = 0
			const countingFetch = (async () => {
				requestCount += 1
				return new Response("ok", { status: 200 })
			}) as typeof fetch

			return Effect.gen(function* () {
				yield* TestClock.setTime(fixedTime)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_dest_platform_fault")
				const userId = asUserId("user_dest_platform_fault")
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				yield* breakRuleQuery(testDb, rule.id)
				// A secret that no longer decrypts, as after a bad key rotation.
				yield* Effect.promise(() =>
					executeSql(testDb, "update alert_destinations set secret_tag = $1 where id = $2", [
						Buffer.alloc(16, 7).toString("base64"),
						destination.id,
					]),
				)

				yield* Effect.forEach([1, 2, 3], (n) =>
					seedDeliveryFor(testDb, orgId, rule.id, destination.id, fixedTime - 1, n),
				)
				yield* alerts.runSchedulerTick()

				assert.strictEqual(requestCount, 0)
				const events = yield* alerts.listDeliveryEvents(orgId)
				// Credentials Maple cannot read take the bounded retries: each first attempt fails and
				// queues its second.
				const attempts = Arr.map(
					events.events,
					(event: { status: string; attemptNumber: number }) => [event.status, event.attemptNumber],
				)
				assert.sameDeepMembers(attempts, [
					["failed", 1],
					["failed", 1],
					["failed", 1],
					["queued", 2],
					["queued", 2],
					["queued", 2],
				])
				const health = yield* readDestinationHealth(testDb, destination.id)
				assert.strictEqual(health?.enabled, true)
				assert.strictEqual(health?.consecutiveFailures, 0)
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
						fetch: countingFetch,
					}),
				),
			)
		})
	})

	it.effect("suppresses duplicate delivery sends across concurrent service instances", () => {
		const fixedTime = 1_710_000_100_000
		const testDb = createTestDb(trackedDbs)
		let requestCount = 0
		const fetchImpl = (async () => {
			requestCount += 1
			return new Response("ok", { status: 200 })
		}) as typeof fetch

		const stub = makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows })
		const overrides = { fetch: fetchImpl }

		return Effect.gen(function* () {
			// One shared TestClock pinned to fixedTime backs every service instance below.
			yield* TestClock.setTime(fixedTime)
			const setup = yield* Effect.gen(function* () {
				const alerts = yield* alertServices
				const orgId = asOrgId("org_dupe_guard")
				const userId = asUserId("user_dupe_guard")
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				return { orgId, destination, rule }
			}).pipe(Effect.provide(makeLayer(testDb, stub, overrides)))

			yield* Effect.promise(() =>
				executeSql(testDb, "update alert_rules set query_spec_json = $1::jsonb where id = $2", [
					"{}",
					setup.rule.id,
				]),
			)

			yield* Effect.promise(() =>
				insertDeliveryEventRow(testDb, {
					id: "00000000-0000-4000-8000-000000000102",
					orgId: setup.orgId,
					incidentId: null,
					ruleId: setup.rule.id,
					destinationId: setup.destination.id,
					deliveryKey: "shared-delivery-key",
					eventType: "test",
					attemptNumber: 1,
					status: "queued",
					scheduledAt: fixedTime - 1,
					payloadJson: JSON.stringify({
						eventType: "test",
						incidentId: null,
						incidentStatus: "resolved",
						dedupeKey: "shared-dedupe-key",
						rule: {
							id: setup.rule.id,
							name: setup.rule.name,
							signalType: setup.rule.signalType,
							severity: setup.rule.severity,
							groupKey: null,
							comparator: setup.rule.comparator,
							threshold: setup.rule.threshold,
							windowMinutes: setup.rule.windowMinutes,
						},
						observed: {
							value: 0,
							sampleCount: 0,
						},
						linkUrl: "http://127.0.0.1:3471/alerts",
						sentAt: DateTime.formatIso(DateTime.makeUnsafe(fixedTime)),
					}),
				}),
			)

			// Two independent service instances race to claim the same queued delivery;
			// the DB-level claim lease must let exactly one of them send it.
			const runTick = Effect.gen(function* () {
				const alerts = yield* alertServices
				return yield* alerts.runSchedulerTick()
			}).pipe(Effect.provide(makeLayer(testDb, stub, overrides)))

			const [tickA, tickB] = yield* Effect.all([runTick, runTick], {
				concurrency: "unbounded",
			})

			const events = yield* Effect.gen(function* () {
				const alerts = yield* alertServices
				return yield* alerts.listDeliveryEvents(setup.orgId)
			}).pipe(Effect.provide(makeLayer(testDb, stub, overrides)))

			assert.strictEqual(requestCount, 1)
			assert.strictEqual(tickA.processedCount + tickB.processedCount, 1)
			assert.strictEqual(
				Option.getOrUndefined(
					Arr.findFirst(events.events, (event) => event.deliveryKey === "shared-delivery-key"),
				)?.status,
				"success",
			)
		})
	})

	it.effect("skips duplicate delivery events and still creates the incident", () => {
		const fixedTime = 1_710_000_200_000
		const testDb = createTestDb(trackedDbs)

		const state = {
			tracesAggregateRows: [
				tracesRow({
					count: 200,
					avgDuration: 40,
					p50Duration: 20,
					p95Duration: 120,
					p99Duration: 240,
					errorRate: 10,
					satisfiedCount: 180,
					toleratingCount: 10,
					apdexScore: 0.925,
				}),
			],
		}
		const overrides = {
			...makeUuidSequence(
				"00000000-0000-4000-8000-000000000001",
				"00000000-0000-4000-8000-000000000002",
				"00000000-0000-4000-8000-000000000003",
				"00000000-0000-4000-8000-000000000004",
				"00000000-0000-4000-8000-000000000005",
			),
			fetch: okFetch,
		}
		const layer = makeLayer(testDb, makeWarehouseStub(state), overrides)

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_tx_rollback")
			const userId = asUserId("user_tx_rollback")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "Immediate trigger",
					severity: "critical",
					enabled: true,
					serviceNames: ["checkout"],
					signalType: "error_rate",
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					minimumSampleCount: 10,
					consecutiveBreachesRequired: 1,
					consecutiveHealthyRequired: 1,
					renotifyIntervalMinutes: 30,
					destinationIds: [destination.id],
				}),
			)
			// Pre-insert a conflicting delivery event with the same delivery key
			// that processEvaluation will generate. With onConflictDoNothing(),
			// the duplicate insert is silently skipped and the incident is still created.
			yield* Effect.promise(() =>
				insertDeliveryEventRow(testDb, {
					id: "00000000-0000-4000-8000-000000000099",
					orgId,
					incidentId: null,
					ruleId: rule.id,
					destinationId: destination.id,
					deliveryKey: `00000000-0000-4000-8000-000000000004:${destination.id}:trigger:${fixedTime}`,
					eventType: "trigger",
					attemptNumber: 1,
					status: "queued",
					scheduledAt: fixedTime + 60_000,
					payloadJson: JSON.stringify({
						eventType: "trigger",
						incidentId: null,
						incidentStatus: "resolved",
						dedupeKey: "conflict-dedupe",
						rule: {
							id: rule.id,
							name: rule.name,
							signalType: rule.signalType,
							severity: rule.severity,
							groupKey: null,
							comparator: rule.comparator,
							threshold: rule.threshold,
							windowMinutes: rule.windowMinutes,
						},
						observed: {
							value: 10,
							sampleCount: 200,
						},
						linkUrl: "http://127.0.0.1:3471/alerts",
						sentAt: DateTime.formatIso(DateTime.makeUnsafe(fixedTime)),
					}),
				}),
			)

			const tick = yield* alerts.runSchedulerTick()
			const incidents = yield* alerts.listIncidents(orgId)
			const events = yield* alerts.listDeliveryEvents(orgId)

			assert.strictEqual(tick.evaluationFailureCount, 0)
			assert.lengthOf(incidents.incidents, 1)
			// Only the pre-existing event — the duplicate was silently skipped
			assert.lengthOf(events.events, 1)
			assert.include(events.events[0]?.deliveryKey ?? "", ":trigger:")
		}).pipe(Effect.provide(layer))
	})

	/**
	 * The delivery queue decides whether to re-enqueue from `error.error.retryable`,
	 * which comes from the failure class's policy. Every delivery failure used to
	 * be one `AlertDeliveryError` carrying `retry: "backoff"`, so a destination
	 * whose credentials had been revoked was retried the full
	 * `MAX_DELIVERY_ATTEMPTS` against a provider that would never accept it.
	 * These two cases are the guard on that split.
	 */
	const deliveryRetryCase = (
		label: string,
		status: number,
		expectRetry: boolean,
		expectedMessage: string,
	) =>
		it.effect(label, () => {
			const fixedTime = 1_710_000_400_000
			const testDb = createTestDb(trackedDbs)
			const respond = (async () => new Response("nope", { status })) as typeof fetch

			return Effect.gen(function* () {
				const alerts = yield* alertServices
				const orgId = asOrgId(`org_retry_${status}`)
				const userId = asUserId(`user_retry_${status}`)
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				const deliveryKey = `retry-${status}-key`

				yield* Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: `00000000-0000-4000-8000-${Str.padStart(12, "0")(String(status))}`,
						orgId,
						incidentId: null,
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey,
						eventType: "test",
						attemptNumber: 1,
						status: "queued",
						scheduledAt: fixedTime - 1,
						payloadJson: JSON.stringify({
							eventType: "test",
							incidentId: null,
							incidentStatus: "resolved",
							dedupeKey: `retry-${status}-dedupe`,
							rule: {
								id: rule.id,
								name: rule.name,
								signalType: rule.signalType,
								severity: rule.severity,
								groupKey: null,
								comparator: rule.comparator,
								threshold: rule.threshold,
								windowMinutes: rule.windowMinutes,
							},
							observed: { value: 0, sampleCount: 0 },
							linkUrl: "http://127.0.0.1:3471/alerts",
							sentAt: DateTime.formatIso(DateTime.makeUnsafe(fixedTime)),
						}),
					}),
				)

				const tick = yield* alerts.runSchedulerTick()
				const events = yield* alerts.listDeliveryEvents(orgId)

				assert.strictEqual(tick.deliveryFailureCount, 1)
				const firstAttempt = Option.getOrUndefined(
					Arr.findFirst(
						events.events,
						(event) => event.deliveryKey === deliveryKey && event.attemptNumber === 1,
					),
				)
				const retryAttempt = Option.getOrUndefined(
					Arr.findFirst(
						events.events,
						(event) => event.deliveryKey === deliveryKey && event.attemptNumber === 2,
					),
				)
				assert.strictEqual(firstAttempt?.status, "failed")
				assert.include(firstAttempt?.errorMessage ?? "", expectedMessage)
				if (expectRetry) {
					assert.strictEqual(retryAttempt?.status, "queued", "a transient failure must retry")
				} else {
					assert.isUndefined(retryAttempt, "a terminal failure must not enqueue another attempt")
				}
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
						now: Effect.succeed(fixedTime),
						fetch: respond,
					}),
				),
			)
		})

	deliveryRetryCase(
		"does not retry a destination that rejected our credentials",
		401,
		false,
		"Webhook delivery failed with 401",
	)
	deliveryRetryCase(
		"retries a destination that is temporarily unavailable",
		503,
		true,
		"Webhook delivery failed with 503",
	)
})
