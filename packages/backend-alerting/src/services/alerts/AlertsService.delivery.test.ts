// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
// BOUNDARY: Test doubles preserve opaque values so the consuming boundary can be exercised.
import {
	AlertDeliveryError,
	AlertDeliveryRejectedError,
	ChatAlertDestinationConfig,
	DiscordAlertDestinationConfig,
	PagerDutyAlertDestinationConfig,
	WebhookAlertDestinationConfig,
} from "@maple/domain/http"
import { ProductId } from "@maple/domain/product"
import { ChatAlertPoster } from "@maple/backend-notifications/ChatAlertPoster"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Clock, Duration, Effect, Layer, Schema, String as Str, DateTime, Option } from "effect"
import { TestClock } from "effect/testing"
import {
	type AlertDestinationId,
	ChatConnectorId,
	ChatWorkspaceId,
	AlertRuleUpsertRequest,
	WarehouseQueryError,
} from "@maple/domain/http"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import {
	type AlertServices,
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
	alertServices,
} from "./alerts-service-test-support"
import {
	aroundWarehouseQueries,
	resolveStubCompiled,
	stubCompiledQuery,
} from "./alerts-warehouse-test-support"

/** Fetch bodies arrive as a string or, from the Effect HTTP client, as bytes. */
const requestBodyText = (body: RequestInit["body"]): string =>
	body instanceof Uint8Array ? new TextDecoder().decode(body) : typeof body === "string" ? body : ""

const freshDb = useFreshTestDb()

describe("AlertsService delivery lease freshness", () => {
	it.effect("claims later rows with a fresh timestamp, not the batch head's", () => {
		const fixedTime = 1_710_000_400_000
		const testDb = freshDb()
		// Virtual scheduler clock: the first delivery "takes" most of the drain
		// budget, so a second claim dated from the batch-head timestamp would
		// expire mid-delivery and an overlapping tick could re-send the event.
		let virtualNow = fixedTime
		let call = 0
		let laterRowLeaseExpiry: number | null = null
		const fetchImpl = (async () => {
			call += 1
			if (call === 1) {
				virtualNow += 19_000
			} else {
				const row = await queryFirstRow<{ claimExpiresAt: Date | null }>(
					testDb,
					`select claim_expires_at as "claimExpiresAt"
					 from alert_delivery_events where delivery_key = 'lease-2'`,
					[],
				)
				laterRowLeaseExpiry = row?.claimExpiresAt?.getTime() ?? null
			}
			return new Response("ok", { status: 200 })
		}) as typeof fetch

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_lease_fresh")
			const userId = asUserId("user_lease_fresh")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			// Break the rule's stored query so the tick's evaluation half queues
			// nothing of its own.
			yield* Effect.promise(() =>
				executeSql(testDb, "update alert_rules set query_spec_json = $1::jsonb where id = $2", [
					"{}",
					rule.id,
				]),
			)

			for (const n of [1, 2]) {
				yield* Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: `00000000-0000-4000-8000-00000000030${n}`,
						orgId,
						incidentId: null,
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey: `lease-${n}`,
						eventType: "test",
						attemptNumber: 1,
						status: "queued",
						// Row 1 first: rows are processed in scheduledAt order.
						scheduledAt: fixedTime - 10 + n,
						payloadJson: JSON.stringify({
							eventType: "test",
							incidentId: null,
							incidentStatus: "resolved",
							dedupeKey: `lease-${n}`,
							observed: { value: 0, sampleCount: 0 },
						}),
					}),
				)
			}
			yield* alerts.runSchedulerTick()

			assert.strictEqual(call, 2)
			// The second claim must be dated from its own claim time (after the
			// 19s "slow" first delivery). A batch-head lease would end at
			// fixedTime + TTL, 19s short of the one this delivery holds.
			assert.isNotNull(laterRowLeaseExpiry)
			assert.isAbove(laterRowLeaseExpiry ?? 0, fixedTime + 30_000)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
					fetch: fetchImpl,
					now: Effect.sync(() => virtualNow),
				}),
			),
		)
	})
})

describe("AlertsService delivery that outlived its claim", () => {
	const INCIDENT_ID = "00000000-0000-4000-8000-000000000391"

	// The send outlives the lease: another worker reclaims the row mid-send.
	const runTakenOverDelivery = (orgSuffix: string, status: number) => {
		const fixedTime = 1_710_000_420_000
		const testDb = freshDb()
		const orgId = asOrgId(`org_claim_lost_${orgSuffix}`)
		const userId = asUserId(`user_claim_lost_${orgSuffix}`)
		let sends = 0
		const fetchImpl = (async () => {
			sends += 1
			await executeSql(
				testDb,
				`update alert_delivery_events set claimed_by = 'another-worker'
				 where delivery_key = 'claim-lost' and attempt_number = 1`,
				[],
			)
			return new Response(status === 200 ? "ok" : "unavailable", { status })
		}) as typeof fetch

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* Effect.promise(() =>
				executeSql(testDb, "update alert_rules set query_spec_json = $1::jsonb where id = $2", [
					"{}",
					rule.id,
				]),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`insert into alert_incidents (
					   id, org_id, rule_id, incident_key, rule_name, group_key, signal_type,
					   severity, status, comparator, threshold, first_triggered_at,
					   last_triggered_at, dedupe_key, created_at, updated_at
					 ) values (
					   $1, $2, $3, $1, 'Rule', 'checkout', 'error_rate', 'critical', 'open',
					   'gt', 5, now(), now(), 'claim-lost', now(), now()
					 )`,
					[INCIDENT_ID, orgId, rule.id],
				),
			)
			yield* Effect.promise(() =>
				insertDeliveryEventRow(testDb, {
					id: "00000000-0000-4000-8000-000000000392",
					orgId,
					incidentId: INCIDENT_ID,
					ruleId: rule.id,
					destinationId: destination.id,
					deliveryKey: "claim-lost",
					eventType: "test",
					attemptNumber: 1,
					status: "queued",
					scheduledAt: fixedTime - 10,
					payloadJson: JSON.stringify({
						eventType: "test",
						incidentId: INCIDENT_ID,
						incidentStatus: "open",
						dedupeKey: "claim-lost",
						observed: { value: 0, sampleCount: 0 },
					}),
				}),
			)
			yield* alerts.runSchedulerTick()

			const attempts = yield* Effect.promise(() =>
				queryFirstRow<{ count: number }>(
					testDb,
					`select count(*)::int as count from alert_delivery_events where delivery_key = 'claim-lost'`,
					[],
				),
			)
			const incident = yield* Effect.promise(() =>
				queryFirstRow<{ lastNotifiedAt: Date | null }>(
					testDb,
					`select last_notified_at as "lastNotifiedAt" from alert_incidents where id = $1`,
					[INCIDENT_ID],
				),
			)
			const original = yield* Effect.promise(() =>
				queryFirstRow<{ status: string; claimedBy: string | null }>(
					testDb,
					`select status, claimed_by as "claimedBy" from alert_delivery_events
					 where delivery_key = 'claim-lost' and attempt_number = 1`,
					[],
				),
			)
			return { sends, attempts: attempts?.count, incident, original }
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
					fetch: fetchImpl,
				}),
			),
		)
	}

	it.effect("a failed send whose claim was taken over queues no retry", () =>
		Effect.gen(function* () {
			{
				const result = yield* runTakenOverDelivery("fail", 503)
				assert.strictEqual(result.sends, 1)
				// The new owner decides the row's outcome and any retry.
				assert.strictEqual(result.attempts, 1)
				assert.deepStrictEqual(result.original, { status: "processing", claimedBy: "another-worker" })
			}
			{
				// a successful send whose claim was taken over does not stamp the incident
				const result = yield* runTakenOverDelivery("ok", 200)
				assert.strictEqual(result.sends, 1)
				assert.strictEqual(result.incident?.lastNotifiedAt, null)
				assert.deepStrictEqual(result.original, { status: "processing", claimedBy: "another-worker" })
			}
		}),
	)
})

describe("AlertsService delivery drain across destinations", () => {
	it.effect("a slow destination costs its own rows, not another destination's page", () => {
		const fixedTime = 1_710_000_450_000
		const testDb = freshDb()
		// Virtual clock: every delivery to the slow endpoint "takes" 15s.
		let virtualNow = fixedTime
		const delivered: Array<string> = []
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url === "https://example.com/maple-alerts") virtualNow += 15_000
			delivered.push(url)
			return new Response("ok", { status: 200 })
		}) as typeof fetch

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_drain_fairness")
			const userId = asUserId("user_drain_fairness")
			const slow = yield* createWebhookDestination(alerts, orgId, userId)
			const fast = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new WebhookAlertDestinationConfig({
					type: "webhook",
					name: "Fast webhook",
					enabled: true,
					url: "https://example.com/fast",
					signingSecret: "webhook-secret",
				}),
			)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, slow.id)
			// Break the rule's stored query so the tick queues nothing of its own.
			yield* Effect.promise(() =>
				executeSql(testDb, "update alert_rules set query_spec_json = $1::jsonb where id = $2", [
					"{}",
					rule.id,
				]),
			)

			// Three rows for the slow endpoint, queued ahead of the fast one's.
			const queued = [
				[slow.id, "slow-1"],
				[slow.id, "slow-2"],
				[slow.id, "slow-3"],
				[fast.id, "fast-1"],
			] as const
			for (const [index, [destinationId, deliveryKey]] of queued.entries()) {
				yield* Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: `00000000-0000-4000-8000-00000000040${index}`,
						orgId,
						incidentId: null,
						ruleId: rule.id,
						destinationId,
						deliveryKey,
						eventType: "test",
						attemptNumber: 1,
						status: "queued",
						scheduledAt: fixedTime - 10 + index,
						payloadJson: JSON.stringify({
							eventType: "test",
							incidentId: null,
							incidentStatus: "resolved",
							dedupeKey: deliveryKey,
							observed: { value: 0, sampleCount: 0 },
						}),
					}),
				)
			}
			yield* alerts.runSchedulerTick()

			const statuses = yield* Effect.promise(() =>
				testDb.pglite.query<{ deliveryKey: string; status: string }>(
					`select delivery_key as "deliveryKey", status from alert_delivery_events order by delivery_key`,
				),
			)
			assert.include(delivered, "https://example.com/fast")
			assert.deepStrictEqual(
				Arr.map(statuses.rows, (row) => [row.deliveryKey, row.status]),
				[
					["fast-1", "success"],
					["slow-1", "success"],
					["slow-2", "success"],
					// Started past the drain budget, so it waits for the next tick.
					["slow-3", "queued"],
				],
			)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
					fetch: fetchImpl,
					now: Effect.sync(() => virtualNow),
				}),
			),
		)
	})
})

describe("AlertsService tick isolation", () => {
	const breachedRows = () =>
		[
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
		] as ReadonlyArray<Record<string, unknown>>

	it.effect("a rule that crashes does not stop the other rules in the tick", () => {
		const testDb = freshDb()
		const crashingOrg = asOrgId("org_crash_rule")
		const base = makeWarehouseStub({ tracesAggregateRows: breachedRows() })
		const crashFor =
			(orgId: string) =>
			<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
				orgId === crashingOrg ? Effect.die(new Error("warehouse client bug")) : effect
		const stub = aroundWarehouseQueries(base, ({ tenant }, effect) => crashFor(tenant.orgId)(effect))

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const healthyOrg = asOrgId("org_crash_neighbour")
			const userId = asUserId("user_crash")
			// Created first, so the crashing rule is evaluated first.
			const crashing = yield* createErrorRateRule(
				alerts,
				crashingOrg,
				userId,
				(yield* createWebhookDestination(alerts, crashingOrg, userId)).id,
			)
			yield* createErrorRateRule(
				alerts,
				healthyOrg,
				userId,
				(yield* createWebhookDestination(alerts, healthyOrg, userId)).id,
			)

			yield* alerts.runSchedulerTick()
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()

			const incidents = yield* alerts.listIncidents(healthyOrg)
			assert.strictEqual(incidents.incidents[0]?.status, "open")
			const crashed = Option.getOrUndefined(
				Arr.findFirst((yield* alerts.listRules(crashingOrg)).rules, (r) => r.id === crashing.id),
			)
			assert.include(crashed?.lastEvaluationError ?? "", "Internal error")
		}).pipe(Effect.provide(makeLayer(testDb, stub, { fetch: okFetch })))
	})

	it.effect("a delivery row that crashes is failed once and does not block the queue", () => {
		const fixedTime = 1_710_000_500_000
		const testDb = freshDb()
		const sent: string[] = []
		const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			sent.push(requestBodyText(init?.body))
			return new Response("ok", { status: 200 })
		}) as typeof fetch

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_poison_delivery")
			const userId = asUserId("user_poison_delivery")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			const insert = (n: number, eventType: string) =>
				Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: `00000000-0000-4000-8000-00000000040${n}`,
						orgId,
						incidentId: null,
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey: `poison-${n}`,
						eventType,
						attemptNumber: 1,
						status: "queued",
						// The corrupt row is the oldest, so it is claimed first.
						scheduledAt: fixedTime - 10 + n,
						payloadJson: JSON.stringify({
							eventType: "test",
							incidentId: null,
							incidentStatus: "resolved",
							dedupeKey: `poison-${n}`,
							observed: { value: 0, sampleCount: 0 },
						}),
					}),
				)
			yield* insert(1, "not-an-event-type")
			yield* insert(2, "test")

			yield* alerts.runSchedulerTick()
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()

			const statuses = yield* Effect.promise(() =>
				queryFirstRow<{ summary: string }>(
					testDb,
					`select string_agg(delivery_key || '=' || status, ',' order by delivery_key) as summary
					 from alert_delivery_events where delivery_key like 'poison-%'`,
					[],
				),
			)
			// Failed once with its attempt time, and not re-queued: its stored
			// event type cannot be read, so the retry insert fails too.
			assert.strictEqual(statuses?.summary, "poison-1=failed,poison-2=success")
			const poison = yield* Effect.promise(() =>
				queryFirstRow<{ attempts: number; attemptedAt: Date | null }>(
					testDb,
					`select count(*)::int as attempts, max(attempted_at) as "attemptedAt"
					 from alert_delivery_events where delivery_key = 'poison-1'`,
					[],
				),
			)
			assert.strictEqual(poison?.attempts, 1)
			assert.isNotNull(poison?.attemptedAt ?? null)
			assert.lengthOf(sent, 1)
			const destinations = yield* alerts.listDestinations(orgId)
			assert.isTrue(destinations.destinations[0]?.enabled)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
					fetch: fetchImpl,
				}),
			),
		)
	})
})

describe("AlertsService delivery drain", () => {
	it.effect("drains a burst larger than one batch in a single tick", () => {
		const fixedTime = 1_710_000_600_000
		const testDb = freshDb()
		const sent = { count: 0 }
		const countingFetch = (async () => {
			sent.count += 1
			return new Response("ok", { status: 200 })
		}) as typeof fetch

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_drain_burst")
			const userId = asUserId("user_drain_burst")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* Effect.forEach(Arr.range(1, 60), (n) =>
				Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: `00000000-0000-4000-8000-${Str.padStart(12, "0")(String(500 + n))}`,
						orgId,
						incidentId: null,
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey: `burst-${n}`,
						eventType: "test",
						attemptNumber: 1,
						status: "queued",
						scheduledAt: fixedTime - 100 + n,
						payloadJson: JSON.stringify({
							eventType: "test",
							incidentId: null,
							incidentStatus: "resolved",
							dedupeKey: `burst-${n}`,
							observed: { value: 0, sampleCount: 0 },
						}),
					}),
				),
			)

			const tick = yield* alerts.runSchedulerTick()

			assert.strictEqual(sent.count, 60)
			assert.strictEqual(tick.processedCount, 60)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
					fetch: countingFetch,
				}),
			),
		)
	})
})

describe("AlertsService chat digests", () => {
	const fixedTime = 1_710_000_900_000
	const workspaceId = Schema.decodeSync(ChatWorkspaceId)("44444444-4444-4444-8444-444444444444")

	const digestIncidentId = "00000000-0000-4000-8000-000000000950"

	/**
	 * Queues `count` trigger deliveries for one chat destination, runs a tick, and reads the queue.
	 * `resolvesWhilePosting` puts them on one incident that resolves while the digest is posted.
	 */
	const runBurst = (
		count: number,
		outcome: "posted" | "skipped" | "rate_limited" | "rejected",
		eventTypeOf: (n: number) => string = () => "trigger",
		resolvesWhilePosting = false,
	) => {
		const testDb = freshDb()
		const posts: Array<string> = []
		const poster = Layer.succeed(ChatAlertPoster, {
			post: (request) =>
				Effect.gen(function* () {
					const card = request.blocks[0]
					posts.push(card?.kind === "alert" ? card.title : "")
					if (resolvesWhilePosting)
						yield* Effect.promise(() =>
							executeSql(
								testDb,
								"update alert_incidents set status = 'resolved', resolved_at = $2 where id = $1",
								[digestIncidentId, DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime))],
							),
						)
					if (outcome === "posted" || outcome === "skipped")
						return {
							connectorName: "Test Chat",
							messageId: outcome === "posted" ? `message-${posts.length}` : null,
						}
					const fields = {
						message: "Discord refused this message",
						destinationType: "chat" as const,
					}
					return yield* outcome === "rejected"
						? new AlertDeliveryRejectedError(fields)
						: new AlertDeliveryError(fields)
				}),
			postDirect: () => Effect.die("no person is paged here"),
			findChannel: () =>
				Effect.succeed({
					connector: Schema.decodeSync(ChatConnectorId)("testchat"),
					workspaceName: "Acme",
					channelName: "incidents",
				}),
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_chat_digest")
			const userId = asUserId("user_chat_digest")
			const destination = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new ChatAlertDestinationConfig({
					type: "chat",
					name: "Incidents",
					workspaceId,
					channelId: "channel-1",
				}),
			)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			if (resolvesWhilePosting) {
				// Break the rule's stored query so the tick does not resolve the incident itself.
				yield* Effect.promise(() =>
					executeSql(testDb, "update alert_rules set query_spec_json = $1::jsonb where id = $2", [
						"{}",
						rule.id,
					]),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO alert_incidents
					   (id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
					    comparator, threshold, first_triggered_at, last_triggered_at, dedupe_key,
					    created_at, updated_at)
					 VALUES ($1, $2, $3, 'k', 'Checkout error rate', '__total__', 'error_rate', 'warning', 'open',
					    'gt', 5, $4, $4, 'dedupe-digest', $4, $4)`,
						[
							digestIncidentId,
							orgId,
							rule.id,
							DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime - 120_000)),
						],
					),
				)
			}
			yield* Effect.forEach(Arr.range(1, count), (n) =>
				Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: `00000000-0000-4000-8000-${Str.padStart(12, "0")(String(900 + n))}`,
						orgId,
						incidentId: resolvesWhilePosting ? digestIncidentId : null,
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey: `digest-${n}`,
						eventType: eventTypeOf(n),
						attemptNumber: 1,
						status: "queued",
						scheduledAt: fixedTime - 100 + n,
						payloadJson: JSON.stringify({
							eventType: eventTypeOf(n) === "test" ? "test" : "trigger",
							dedupeKey: `digest-${n}`,
						}),
					}),
				),
			)
			yield* alerts.runSchedulerTick()
			const queue = yield* Effect.promise(() =>
				queryFirstRow<{ summary: string }>(
					testDb,
					`select string_agg(status || '@' || attempt_number, ',' order by status, attempt_number) as summary
					 from alert_delivery_events where delivery_key like 'digest-%'`,
					[],
				),
			)
			const health = yield* Effect.promise(() =>
				queryFirstRow<{ failures: number; enabled: boolean }>(
					testDb,
					"select consecutive_failures as failures, enabled from alert_destinations where id = $1",
					[destination.id],
				),
			)
			const allClears = yield* Effect.promise(() =>
				queryFirstRow<{ count: number }>(
					testDb,
					`select count(*)::int as count from alert_delivery_events
					 where incident_id = $1 and event_type = 'resolve'`,
					[digestIncidentId],
				),
			)
			const ledger = yield* Effect.promise(() =>
				queryFirstRow<{ count: number }>(
					testDb,
					"select count(*)::int as count from alert_delivery_sends",
					[],
				),
			)
			return {
				posts,
				queue: queue?.summary ?? "",
				health,
				allClears: allClears?.count ?? 0,
				ledgered: ledger?.count,
			}
		}).pipe(
			Effect.provide(
				makeLayer(
					testDb,
					makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }),
					undefined,
					undefined,
					poster,
				),
			),
		)
	}

	it.effect("sends a burst of five for one channel as one digest and delivers every row", () =>
		Effect.gen(function* () {
			{
				const { posts, queue } = yield* runBurst(5, "posted")
				assert.deepStrictEqual(posts, ["\u{1F514} 5 alert notifications"])
				assert.strictEqual(queue, Arr.join(Array(5).fill("success@1"), ","))
			}
			{
				// queues one all-clear for a digest that landed after its incident resolved
				const { queue, allClears } = yield* runBurst(5, "posted", undefined, true)
				assert.strictEqual(queue, Arr.join(Array(5).fill("success@1"), ","))
				assert.strictEqual(allClears, 1)
			}
			{
				// queues no all-clear for a digest the workspace skipped
				const { queue, allClears } = yield* runBurst(5, "skipped", undefined, true)
				assert.strictEqual(queue, Arr.join(Array(5).fill("skipped@1"), ","))
				assert.strictEqual(allClears, 0)
			}
			{
				// records a single skipped post as skipped, with no all-clear and no ledger row
				const { queue, allClears, ledgered } = yield* runBurst(1, "skipped", undefined, true)
				assert.strictEqual(queue, "skipped@1")
				assert.strictEqual(allClears, 0)
				assert.strictEqual(ledgered, 0)
			}
			{
				// keeps two deliveries as two ordinary messages
				const { posts, queue } = yield* runBurst(2, "posted")
				assert.lengthOf(posts, 2)
				assert.notInclude(Arr.join(posts, ","), "alert notifications")
				assert.strictEqual(queue, "success@1,success@1")
			}
			{
				// counts a refused digest as one destination failure, not one per row
				const { posts, queue, health } = yield* runBurst(4, "rejected")
				assert.lengthOf(posts, 1)
				assert.strictEqual(queue, Arr.join(Array(4).fill("failed@1"), ","))
				assert.strictEqual(health?.failures, 1)
				assert.isTrue(health?.enabled)
			}
			{
				// finishes every row of a failed digest even when one row's recovery fails
				// The first row's stored event type cannot be read, so its retry insert fails.
				const { queue } = yield* runBurst(4, "rate_limited", (n) =>
					n === 1 ? "not-an-event-type" : "trigger",
				)
				assert.strictEqual(
					queue,
					Arr.join([...Array(4).fill("failed@1"), ...Array(3).fill("queued@2")], ","),
				)
			}
		}),
	)

	it.effect("posts a digest where its first row sits in the batch, after earlier deliveries", () =>
		Effect.gen(function* () {
			{
				const { posts } = yield* runBurst(5, "posted", (n) => (n === 1 ? "test" : "trigger"))
				assert.lengthOf(posts, 2)
				assert.notInclude(posts[0], "alert notifications")
				assert.strictEqual(posts[1], "\u{1F514} 4 alert notifications")
			}
			{
				// leaves every row of a failed digest queued for a retry
				const { posts, queue } = yield* runBurst(5, "rate_limited")
				assert.lengthOf(posts, 1)
				assert.strictEqual(
					queue,
					Arr.join([...Array(5).fill("failed@1"), ...Array(5).fill("queued@2")], ","),
				)
			}
		}),
	)
})

describe("AlertsService chat destination test", () => {
	it.effect("says a test was skipped when the workspace has alert notifications off", () => {
		const testDb = freshDb()
		const poster = Layer.succeed(ChatAlertPoster, {
			post: () => Effect.succeed({ connectorName: "Test Chat", messageId: null }),
			postDirect: () => Effect.die("no person is paged here"),
			findChannel: () =>
				Effect.succeed({
					connector: Schema.decodeSync(ChatConnectorId)("testchat"),
					workspaceName: "Acme",
					channelName: "incidents",
				}),
		})
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const orgId = asOrgId("org_chat_test")
			const userId = asUserId("user_chat_test")
			const destination = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new ChatAlertDestinationConfig({
					type: "chat",
					name: "Incidents",
					workspaceId: Schema.decodeSync(ChatWorkspaceId)("45454545-4545-4545-8545-454545454545"),
					channelId: "channel-1",
				}),
			)
			const tested = yield* alerts.testDestination(orgId, userId, adminGrants, destination.id)
			assert.strictEqual(
				tested.message,
				"Skipped: alert notifications are off for this Test Chat workspace",
			)
		}).pipe(
			Effect.provide(
				makeLayer(
					testDb,
					makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }),
					undefined,
					undefined,
					poster,
				),
			),
		)
	})
})

describe("alert delivery for a product org", () => {
	it.effect("a product org's webhook and chat messages link to its app and carry its name", () => {
		const testDb = freshDb()
		const bodies: Array<{ readonly url: string; readonly body: string }> = []
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			bodies.push({
				url: String(input instanceof Request ? input.url : input),
				body: requestBodyText(init?.body),
			})
			return new Response("ok", { status: 200 })
		}) as typeof fetch
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const orgId = asOrgId("org_product_delivery")
			const userId = asUserId("user_product_delivery")
			const webhook = yield* createWebhookDestination(alerts, orgId, userId)
			const discord = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new DiscordAlertDestinationConfig({
					type: "discord",
					name: "Alerts channel",
					webhookUrl: "https://discord.com/api/webhooks/1/token",
				}),
			)
			yield* alerts.testDestination(orgId, userId, adminGrants, webhook.id)
			yield* alerts.testDestination(orgId, userId, adminGrants, discord.id)

			const sentTo = (host: string) =>
				Arr.findFirst(bodies, (sent) => Str.includes(host)(sent.url)).pipe(
					Option.map((sent) => sent.body),
					Option.getOrElse(() => ""),
				)
			const payload: { readonly linkUrl?: string; readonly product?: { readonly name: string } } =
				JSON.parse(sentTo("example.com"))
			assert.match(payload.linkUrl ?? "", /^https:\/\/app\.acme\.test\//)
			assert.deepStrictEqual(payload.product, { name: "Acme" })
			const discordBody = sentTo("discord.com")
			assert.include(discordBody, "Open in Acme")
			assert.include(discordBody, "https://app.acme.test/")
			assert.notInclude(discordBody, "Open in Maple")
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
					fetch: fetchImpl,
					orgLinks: {
						productId: Schema.decodeSync(ProductId)("acme"),
						name: "Acme",
						baseUrl: "https://app.acme.test",
						fromName: "Acme",
					},
				}),
			),
		)
	})
})

describe("alert incident open uniqueness", () => {
	const insertOpenIncident = (testDb: TestDb, id: string, status = "open") =>
		executeSql(
			testDb,
			`
        insert into alert_incidents (
          id, org_id, rule_id, incident_key, rule_name, group_key, signal_type,
          severity, status, comparator, threshold, first_triggered_at,
          last_triggered_at, dedupe_key, created_at, updated_at
        ) values (
          $1, 'org_unique', 'rule_unique', $1, 'Rule', 'checkout', 'error_rate',
          'critical', $2, 'gt', 5, now(), now(), 'org_unique:rule_unique:checkout',
          now(), now()
        )
      `,
			[id, status],
		)

	it.effect("rejects a second open incident for the same (rule, group)", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* Effect.promise(() => insertOpenIncident(testDb, "inc-open-1"))
			// The partial unique index is the backstop for an expired scheduler
			// claim: two overlapping ticks can both decide to open, but only one
			// row can exist.
			const second = yield* Effect.promise(() =>
				insertOpenIncident(testDb, "inc-open-2").then(
					() => "inserted" as const,
					() => "conflict" as const,
				),
			)
			assert.strictEqual(second, "conflict")

			// Resolved history does not participate: after resolving the first,
			// a new open incident for the same key is legal again.
			yield* Effect.promise(() =>
				executeSql(testDb, "update alert_incidents set status = 'resolved' where id = $1", [
					"inc-open-1",
				]),
			)
			const third = yield* Effect.promise(() =>
				insertOpenIncident(testDb, "inc-open-3").then(
					() => "inserted" as const,
					() => "conflict" as const,
				),
			)
			assert.strictEqual(third, "inserted")
		})
	})
})

describe("AlertsService held incidents", () => {
	const DAY_MS = 24 * 60 * 60_000

	/** A `service_operations_minutely` liveness row for one probe window. */
	const livenessRow = (spanCount: number): Record<string, unknown> => ({
		minutesWithData: spanCount > 0 ? 5 : 0,
		spanCount,
		estimatedSpanCount: spanCount,
		errorCount: 0,
		estimatedErrorCount: 0,
		lastSeen: "2023-11-14 22:13:00",
	})

	/** The `startTime` literal of a compiled liveness query, as epoch ms. */
	const probeWindowStartMs = (sql: string): number | null => {
		const match = />= '(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})'/.exec(sql)
		return match?.[1] === undefined ? null : Date.parse(`${Str.replace(" ", "T")(match[1])}Z`)
	}

	/**
	 * Which of the three probe windows a start time names, and its count. The
	 * observed window is exactly one rule window (5m) back from the tick; the
	 * onset baseline ends at incident onset, which is at least a minute earlier.
	 */
	const probeCount = (liveness: LivenessState, startMs: number, service?: string): number =>
		startMs <= liveness.nowMs - 23 * 60 * 60_000
			? liveness.priorDay
			: startMs >= liveness.nowMs - 5 * 60_000 - 1_000
				? (Option.getOrUndefined(
						Option.map(
							Option.fromUndefinedOr(service),
							(service) => liveness.observedByService?.[service],
						),
					) ?? liveness.observed)
				: liveness.onset

	interface LivenessState {
		/** Span count for the quiet window ending at the tick. */
		observed: number
		/** Per-service override of `observed`, for a loud sibling next to a dark service. */
		observedByService?: Record<string, number>
		/** Span count for the window ending at incident onset. */
		onset: number
		/** Span count for the same window yesterday; 0 for a service with no prior day. */
		priorDay: number
		/** Make every liveness probe fail, so the verdict is `probe_failed`. */
		failProbe: boolean
		/** The test clock, mirrored so the stub can tell the three windows apart. */
		nowMs: number
	}

	/**
	 * Routes the rule's own evaluation to `rows` and every liveness probe to the
	 * window-specific counts in `liveness`, telling the windows apart by their
	 * start time: yesterday is a day back, observed ends at the tick, and
	 * anything else is the onset baseline.
	 */
	interface LivenessStubState {
		rows: ReadonlyArray<Record<string, unknown>>
		liveness: LivenessState
	}

	const makeLivenessStub = (state: LivenessStubState): WarehouseQueryServiceApi => {
		const evaluationRows = () => Effect.succeed(state.rows)
		// A `serviceNames` rule evaluates one service-filtered plan per service;
		// honour that filter so a silent service really sees an empty window.
		const rowsForQuery = (sql: string) => {
			const scoped = /ServiceName (?:= '([^']+)'|IN \('([^']+)'\))/.exec(sql)
			const service = scoped?.[1] ?? scoped?.[2]
			return service === undefined
				? state.rows
				: Arr.filter(state.rows, (row) => row.groupName === service)
		}
		return {
			...makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }),
			warmRoute: () => Effect.void,
			rawSqlQuery: evaluationRows,
			compiledQuery: stubCompiledQuery((_options, _tenant, readSql) => {
				const sql = readSql()
				// The org-wide pulse (a rule with no service scope): same counts,
				// union shape.
				if (Str.includes("service_overview_spans")(sql)) {
					const startMs = probeWindowStartMs(sql) ?? state.liveness.nowMs
					return Effect.succeed([
						{ signal: "spans", count: probeCount(state.liveness, startMs), lastSeen: "" },
					])
				}
				return Effect.succeed(rowsForQuery(sql))
			}),
			compiledQueryWithCapabilities: (_tenant, compile) => {
				const query = Effect.runSync(compile(baselineWarehouseCapabilities()))
				return query.decodeRows(rowsForQuery(query.sql)).pipe(Effect.orDie)
			},
			compiledQueryFirst: (_tenant, compiled) =>
				Effect.gen(function* () {
					const query = resolveStubCompiled(compiled)
					if (!Str.includes("service_operations_minutely")(query.sql)) {
						return yield* query.decodeFirstRow(state.rows).pipe(Effect.orDie)
					}
					if (state.liveness.failProbe) {
						return yield* new WarehouseQueryError({
							message: "probe failed",
							pipeName: "liveness",
						})
					}
					const startMs = probeWindowStartMs(query.sql) ?? state.liveness.nowMs
					const service = /ServiceName = '([^']+)'/.exec(query.sql)?.[1]
					return yield* query
						.decodeFirstRow([livenessRow(probeCount(state.liveness, startMs, service))])
						.pipe(Effect.orDie)
				}),
		}
	}

	const breaching = (groupName: string) =>
		tracesRow({ groupName, count: 500, errorRate: 42, estimatedSpanCount: 500 })

	/**
	 * Grouped by service, both groups breaching, one incident each after a
	 * single tick. A group that drops out of the results is an orphan; a
	 * `serviceNames` rule evaluates each service on its own instead and lands
	 * in the skipped path — see the multi-service test below.
	 */
	const createTwoServiceRule = (
		alerts: AlertServices,
		orgId: ReturnType<typeof asOrgId>,
		userId: ReturnType<typeof asUserId>,
		destinationId: AlertDestinationId,
		scope: { groupBy: ["service.name"] } | { serviceNames: ["checkout", "payments"] } = {
			groupBy: ["service.name"],
		},
	) =>
		alerts.createRule(
			orgId,
			userId,
			adminGrants,
			new AlertRuleUpsertRequest({
				name: "Grouped error rate",
				severity: "critical",
				enabled: true,
				...scope,
				signalType: "error_rate",
				comparator: "gt",
				threshold: 5,
				windowMinutes: 5,
				minimumSampleCount: 10,
				consecutiveBreachesRequired: 1,
				consecutiveHealthyRequired: 1,
				renotifyIntervalMinutes: 30,
				destinationIds: [destinationId],
			}),
		)

	const tickAfter = (state: { liveness: LivenessState }, alerts: AlertServices, minutes: number) =>
		Effect.gen(function* () {
			yield* TestClock.adjust(Duration.minutes(minutes))
			state.liveness.nowMs = yield* Clock.currentTimeMillis
			yield* alerts.runSchedulerTick()
		})

	const paymentsIncident = (alerts: AlertServices, orgId: ReturnType<typeof asOrgId>) =>
		Effect.map(alerts.listIncidents(orgId), (list) => {
			const incident = Option.getOrUndefined(
				Arr.findFirst(list.incidents, (i) => i.groupKey === "payments"),
			)
			assert.ok(incident, "payments incident missing")
			return incident
		})

	it.effect("holds an orphaned group whose traffic collapsed, then resolves at the ceiling", () => {
		const testDb = freshDb()
		const state = {
			rows: [breaching("checkout"), breaching("payments")],
			// Peak at onset, a thin evening now, no prior day to compare against.
			liveness: { observed: 19, onset: 172, priorDay: 0, failProbe: false, nowMs: 0 },
		}

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			state.liveness.nowMs = DEFAULT_CLOCK_EPOCH_MS
			const alerts = yield* alertServices
			const orgId = asOrgId("org_hold_ceiling")
			const userId = asUserId("user_hold_ceiling")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createTwoServiceRule(alerts, orgId, userId, destination.id)

			yield* alerts.runSchedulerTick()
			assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 2)

			// payments vanishes from the results while its traffic is at 11% of onset.
			state.rows = [breaching("checkout")]
			yield* tickAfter(state, alerts, 1)

			const held = yield* paymentsIncident(alerts, orgId)
			assert.strictEqual(held.status, "open")
			assert.strictEqual(held.holdReason, "volume_collapsed")
			assert.strictEqual(
				held.heldSince,
				DateTime.formatIso(DateTime.makeUnsafe(DEFAULT_CLOCK_EPOCH_MS + 60_000)),
			)
			assert.strictEqual(held.resolvedAt, null)
			const eventsWhileHeld = yield* alerts.listDeliveryEvents(orgId)
			assert.deepStrictEqual(
				Arr.map(eventsWhileHeld.events, (e) => e.eventType),
				["trigger", "trigger"],
				"a hold must not notify",
			)

			// Still held short of the ceiling (max(3 × 5m, 30m) = 30m): same reason,
			// same clock.
			yield* tickAfter(state, alerts, 20)
			const stillHeld = yield* paymentsIncident(alerts, orgId)
			assert.strictEqual(stillHeld.status, "open")
			assert.strictEqual(stillHeld.heldSince, held.heldSince)

			// Past the ceiling the absence is believed and the incident resolves,
			// telling the destination why.
			yield* tickAfter(state, alerts, 10)
			const resolved = yield* paymentsIncident(alerts, orgId)
			assert.strictEqual(resolved.status, "resolved")
			assert.strictEqual(resolved.holdReason, null)
			assert.strictEqual(resolved.heldSince, null)
			// One resolve, for payments; checkout's 30-minute renotify is the only
			// other event in the meantime.
			const events = yield* alerts.listDeliveryEvents(orgId)
			assert.deepStrictEqual(
				Arr.filter(
					Arr.map(events.events, (e) => e.eventType),
					(type) => type !== "renotify",
				),
				["resolve", "trigger", "trigger"],
			)

			// The still-breaching group was never touched.
			const checkout = Option.getOrUndefined(
				Arr.findFirst(
					(yield* alerts.listIncidents(orgId)).incidents,
					(i) => i.groupKey === "checkout",
				),
			)
			assert.strictEqual(checkout?.status, "open")
			assert.strictEqual(checkout?.holdReason, null)
		}).pipe(Effect.provide(makeLayer(testDb, makeLivenessStub(state), { fetch: okFetch })))
	})

	it.effect("resolves a held incident as soon as telemetry is back", () => {
		const testDb = freshDb()
		const state = {
			rows: [breaching("checkout"), breaching("payments")],
			liveness: { observed: 0, onset: 172, priorDay: 0, failProbe: false, nowMs: 0 },
		}

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			state.liveness.nowMs = DEFAULT_CLOCK_EPOCH_MS
			const alerts = yield* alertServices
			const orgId = asOrgId("org_hold_return")
			const userId = asUserId("user_hold_return")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createTwoServiceRule(alerts, orgId, userId, destination.id)
			yield* alerts.runSchedulerTick()

			// The service went completely dark: an outage, held for up to six hours.
			state.rows = [breaching("checkout")]
			yield* tickAfter(state, alerts, 1)
			assert.strictEqual((yield* paymentsIncident(alerts, orgId)).holdReason, "no_data")

			// Traffic returns at its usual level and the group is still absent from
			// the results: the breach really is over.
			state.liveness.observed = 170
			yield* tickAfter(state, alerts, 1)
			const resolved = yield* paymentsIncident(alerts, orgId)
			assert.strictEqual(resolved.status, "resolved")
			assert.strictEqual(resolved.holdReason, null)
		}).pipe(Effect.provide(makeLayer(testDb, makeLivenessStub(state), { fetch: okFetch })))
	})

	it.effect("reads a nightly dip against yesterday night and resolves without a hold", () => {
		const testDb = freshDb()
		const state = {
			rows: [breaching("checkout"), breaching("payments")],
			// 19 now against 172 at onset would collapse; against 22 this hour
			// yesterday it is a normal night.
			liveness: { observed: 19, onset: 172, priorDay: 22, failProbe: false, nowMs: 0 },
		}

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS + DAY_MS)
			state.liveness.nowMs = DEFAULT_CLOCK_EPOCH_MS + DAY_MS
			const alerts = yield* alertServices
			const orgId = asOrgId("org_hold_prior_day")
			const userId = asUserId("user_hold_prior_day")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createTwoServiceRule(alerts, orgId, userId, destination.id)
			yield* alerts.runSchedulerTick()

			state.rows = [breaching("checkout")]
			yield* tickAfter(state, alerts, 1)
			const resolved = yield* paymentsIncident(alerts, orgId)
			assert.strictEqual(resolved.status, "resolved")
			assert.strictEqual(resolved.holdReason, null)
		}).pipe(Effect.provide(makeLayer(testDb, makeLivenessStub(state), { fetch: okFetch })))
	})

	it.effect("suppresses the resolve of an orphaned group whose trigger was flap-suppressed", () => {
		const testDb = freshDb()
		const state = {
			rows: [breaching("checkout"), breaching("payments")],
			liveness: { observed: 19, onset: 172, priorDay: 22, failProbe: false, nowMs: 0 },
		}

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS + DAY_MS)
			state.liveness.nowMs = DEFAULT_CLOCK_EPOCH_MS + DAY_MS
			const alerts = yield* alertServices
			const orgId = asOrgId("org_orphan_flap")
			const userId = asUserId("user_orphan_flap")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createTwoServiceRule(alerts, orgId, userId, destination.id)
			yield* alerts.runSchedulerTick()

			// Flap 1: the group drops out and its all-clear is delivered.
			state.rows = [breaching("checkout")]
			yield* tickAfter(state, alerts, 1)
			// Flap 2 inside the renotify interval: the reopen's trigger is
			// suppressed, so its orphan resolve must stay quiet too.
			state.rows = [breaching("checkout"), breaching("payments")]
			yield* tickAfter(state, alerts, 1)
			state.rows = [breaching("checkout")]
			yield* tickAfter(state, alerts, 1)

			const payments = Arr.filter(
				(yield* alerts.listIncidents(orgId)).incidents,
				(incident) => incident.groupKey === "payments",
			)
			assert.lengthOf(payments, 2)
			assert.isTrue(Arr.every(payments, (incident) => incident.status === "resolved"))
			const events = yield* alerts.listDeliveryEvents(orgId)
			assert.deepStrictEqual(
				Arr.map(events.events, (event: { eventType: string }) => event.eventType).sort(),
				["resolve", "trigger", "trigger"],
			)
		}).pipe(Effect.provide(makeLayer(testDb, makeLivenessStub(state), { fetch: okFetch })))
	})

	it.effect("a breach ends the hold and a later hold starts a fresh clock", () => {
		const testDb = freshDb()
		const state = {
			rows: [breaching("checkout"), breaching("payments")],
			liveness: { observed: 19, onset: 172, priorDay: 0, failProbe: false, nowMs: 0 },
		}

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			state.liveness.nowMs = DEFAULT_CLOCK_EPOCH_MS
			const alerts = yield* alertServices
			const orgId = asOrgId("org_hold_rebreach")
			const userId = asUserId("user_hold_rebreach")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createTwoServiceRule(alerts, orgId, userId, destination.id)
			yield* alerts.runSchedulerTick()

			state.rows = [breaching("checkout")]
			yield* tickAfter(state, alerts, 1)
			const firstHold = yield* paymentsIncident(alerts, orgId)
			assert.strictEqual(firstHold.holdReason, "volume_collapsed")

			// The breach comes back: same incident, hold cleared, no new trigger.
			state.rows = [breaching("checkout"), breaching("payments")]
			yield* tickAfter(state, alerts, 1)
			const rebreached = yield* paymentsIncident(alerts, orgId)
			assert.strictEqual(rebreached.id, firstHold.id)
			assert.strictEqual(rebreached.status, "open")
			assert.strictEqual(rebreached.holdReason, null)
			assert.strictEqual(rebreached.heldSince, null)
			assert.lengthOf((yield* alerts.listDeliveryEvents(orgId)).events, 2)

			// Quiet again 25 minutes later: the clock starts now, not at the first
			// hold, so this is nowhere near the 30-minute ceiling.
			state.rows = [breaching("checkout")]
			yield* tickAfter(state, alerts, 25)
			const secondHold = yield* paymentsIncident(alerts, orgId)
			assert.strictEqual(secondHold.status, "open")
			assert.strictEqual(
				secondHold.heldSince,
				DateTime.formatIso(DateTime.makeUnsafe(state.liveness.nowMs)),
			)
			yield* tickAfter(state, alerts, 5)
			assert.strictEqual((yield* paymentsIncident(alerts, orgId)).status, "open")
		}).pipe(Effect.provide(makeLayer(testDb, makeLivenessStub(state), { fetch: okFetch })))
	})

	it.effect("gates a multi-service rule's silent service the same way as an orphaned group", () => {
		const testDb = freshDb()
		// `serviceNames` rules evaluate each service on its own, so a silent
		// service is a `skipped` evaluation on an open incident rather than an
		// orphan. Before the gate that froze the incident forever.
		// checkout stays loud throughout; only payments thins out. The probe must
		// scope to the quiet service: summed with checkout the ratio is 189/344 and
		// checkout's traffic would vouch for payments.
		const state: LivenessStubState = {
			rows: [breaching("checkout"), breaching("payments")],
			liveness: {
				observed: 19,
				observedByService: { checkout: 170 },
				onset: 172,
				priorDay: 0,
				failProbe: false,
				nowMs: 0,
			},
		}

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			state.liveness.nowMs = DEFAULT_CLOCK_EPOCH_MS
			const alerts = yield* alertServices
			const orgId = asOrgId("org_hold_multi_service")
			const userId = asUserId("user_hold_multi_service")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createTwoServiceRule(alerts, orgId, userId, destination.id, {
				serviceNames: ["checkout", "payments"],
			})
			yield* alerts.runSchedulerTick()
			assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 2)

			state.rows = [breaching("checkout")]
			yield* tickAfter(state, alerts, 1)
			const held = yield* paymentsIncident(alerts, orgId)
			assert.strictEqual(held.status, "open")
			assert.strictEqual(held.holdReason, "volume_collapsed")

			state.liveness.observedByService = { checkout: 170, payments: 170 }
			yield* tickAfter(state, alerts, 1)
			const resolved = yield* paymentsIncident(alerts, orgId)
			assert.strictEqual(resolved.status, "resolved")
			assert.strictEqual(resolved.holdReason, null)
			const events = yield* alerts.listDeliveryEvents(orgId)
			assert.deepStrictEqual(
				Arr.map(events.events, (e) => e.eventType),
				["resolve", "trigger", "trigger"],
			)
		}).pipe(Effect.provide(makeLayer(testDb, makeLivenessStub(state), { fetch: okFetch })))
	})

	it.effect("never resolves on the clock while the probe itself is failing", () => {
		const testDb = freshDb()
		const state = {
			rows: [breaching("checkout"), breaching("payments")],
			liveness: { observed: 172, onset: 172, priorDay: 0, failProbe: true, nowMs: 0 },
		}

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			state.liveness.nowMs = DEFAULT_CLOCK_EPOCH_MS
			const alerts = yield* alertServices
			const orgId = asOrgId("org_hold_probe_failed")
			const userId = asUserId("user_hold_probe_failed")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createTwoServiceRule(alerts, orgId, userId, destination.id)
			yield* alerts.runSchedulerTick()

			state.rows = [breaching("checkout")]
			yield* tickAfter(state, alerts, 1)
			assert.strictEqual((yield* paymentsIncident(alerts, orgId)).holdReason, "probe_failed")

			// Seven hours of our own warehouse failing says nothing about their
			// traffic: still held.
			yield* tickAfter(state, alerts, 7 * 60)
			assert.strictEqual((yield* paymentsIncident(alerts, orgId)).status, "open")

			// The first successful probe decides.
			state.liveness.failProbe = false
			yield* tickAfter(state, alerts, 1)
			assert.strictEqual((yield* paymentsIncident(alerts, orgId)).status, "resolved")
		}).pipe(Effect.provide(makeLayer(testDb, makeLivenessStub(state), { fetch: okFetch })))
	})
})

describe("AlertsService PagerDuty acknowledgements", () => {
	const fixedTime = 1_710_000_400_000

	const run = (acknowledged: boolean) => {
		const testDb = freshDb()
		const bodies: Array<string> = []
		const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			bodies.push(requestBodyText(init?.body))
			return new Response("{}", { status: 202 })
		}) as typeof fetch
		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_pd_ack")
			const userId = asUserId("user_pd_ack")
			const destination = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new PagerDutyAlertDestinationConfig({
					type: "pagerduty",
					name: "On-call",
					enabled: true,
					integrationKey: "abcdefghijklmnopqrstuvwxyz012345",
				}),
			)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			// Break the rule's stored query so the tick queues nothing of its own.
			yield* Effect.promise(() =>
				executeSql(testDb, "update alert_rules set query_spec_json = $1::jsonb where id = $2", [
					"{}",
					rule.id,
				]),
			)
			const incidentId = "00000000-0000-4000-8000-000000000401"
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO alert_incidents
					   (id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
					    comparator, threshold, first_triggered_at, last_triggered_at, dedupe_key,
					    last_notified_at, acknowledged_at, acknowledged_by_name, acknowledged_via,
					    created_at, updated_at)
					 VALUES ($1, $2, $3, 'k', 'Checkout error rate', '__total__', 'error_rate', 'warning', 'open',
					    'gt', 5, now(), now(), 'dedupe-ack', to_timestamp(1000), $4, 'sam', 'slack', now(), now())`,
					[
						incidentId,
						orgId,
						rule.id,
						acknowledged ? DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime - 1000)) : null,
					],
				),
			)
			bodies.length = 0
			yield* Effect.promise(() =>
				insertDeliveryEventRow(testDb, {
					id: "00000000-0000-4000-8000-000000000402",
					orgId,
					incidentId,
					ruleId: rule.id,
					destinationId: destination.id,
					deliveryKey: "ack-1",
					eventType: "acknowledge",
					attemptNumber: 1,
					status: "queued",
					scheduledAt: fixedTime - 500,
					payloadJson: JSON.stringify({
						eventType: "acknowledge",
						incidentId,
						dedupeKey: "dedupe-ack",
						rule: { id: rule.id, name: "Checkout error rate", severity: "warning" },
					}),
				}),
			)
			yield* alerts.runSchedulerTick()
			const row = yield* Effect.promise(() =>
				queryFirstRow<{ status: string; message: string | null; notified: Date | null }>(
					testDb,
					`select d.status, d.provider_message as message, i.last_notified_at as notified
					   from alert_delivery_events d join alert_incidents i on i.id = d.incident_id
					  where d.delivery_key = 'ack-1'`,
					[],
				),
			)
			return { bodies, row }
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
					fetch: fetchImpl,
				}),
			),
		)
	}

	it.effect("sends the queued acknowledge without restarting the reminder clock", () =>
		Effect.gen(function* () {
			{
				const { bodies, row } = yield* run(true)
				assert.deepStrictEqual(
					Arr.map(bodies, (body) => JSON.parse(body)),
					[
						{
							routing_key: "abcdefghijklmnopqrstuvwxyz012345",
							event_action: "acknowledge",
							dedup_key: "dedupe-ack",
						},
					],
				)
				assert.strictEqual(row?.status, "success")
				assert.strictEqual(row?.notified?.getTime(), 1_000_000)
			}
			{
				// skips an acknowledge the incident no longer holds, so a fresh page stays loud
				const { bodies, row } = yield* run(false)
				assert.deepStrictEqual(bodies, [])
				assert.strictEqual(row?.status, "skipped")
				assert.strictEqual(row?.message, "Skipped: the incident is no longer acknowledged")
			}
		}),
	)
})
