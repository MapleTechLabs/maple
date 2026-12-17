// SAFETY-FILE: JSON in this test is emitted by the fixture before its fields are asserted.
// Replays of the lease and all-clear counterexamples in packages/alerting-core/src/protocols/.
import {
	type AlertDestinationId,
	AlertIncidentId,
	EmailAlertDestinationConfig,
	WebhookAlertDestinationConfig,
} from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { DateTime, Array as Arr, Duration, Effect, Fiber, Order, Schema } from "effect"
import type { AlertIncidentActor } from "./AlertIncidentAckService"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { TestClock } from "effect/testing"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import {
	DEFAULT_CLOCK_EPOCH_MS,
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	emptyWarehouseRows,
	insertDeliveryEventRow,
	makeLayer,
	makeWarehouseStub,
	stubEmailService,
	tracesRow,
} from "./alerts-service-test-support"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

const fixedTime = 1_710_000_500_000
const INCIDENT_ID = "00000000-0000-4000-8000-000000000501"
const DELIVERY_KEY = "race-page"

const warehouse = () => makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows })

type Alerts = Effect.Success<typeof alertServices>

/** An open incident with one queued trigger page; the rule itself queues nothing. */
const seedQueuedPage = (
	testDb: TestDb,
	suffix: string,
	destinationOf: (
		alerts: Alerts,
		orgId: ReturnType<typeof asOrgId>,
		userId: ReturnType<typeof asUserId>,
	) => Effect.Effect<{ readonly id: AlertDestinationId }, unknown>,
) =>
	Effect.gen(function* () {
		const alerts = yield* alertServices
		const orgId = asOrgId(`org_race_${suffix}`)
		const userId = asUserId(`user_race_${suffix}`)
		const destination = yield* Effect.orDie(destinationOf(alerts, orgId, userId))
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
				   'gt', 5, now(), now(), $4, now(), now()
				 )`,
				[INCIDENT_ID, orgId, rule.id, DELIVERY_KEY],
			),
		)
		yield* Effect.promise(() =>
			insertDeliveryEventRow(testDb, {
				id: "00000000-0000-4000-8000-000000000502",
				orgId,
				incidentId: INCIDENT_ID,
				ruleId: rule.id,
				destinationId: destination.id,
				deliveryKey: DELIVERY_KEY,
				eventType: "trigger",
				attemptNumber: 1,
				status: "queued",
				scheduledAt: fixedTime - 10,
				payloadJson: JSON.stringify({
					eventType: "trigger",
					incidentId: INCIDENT_ID,
					incidentStatus: "open",
					dedupeKey: DELIVERY_KEY,
					observed: { value: 9, sampleCount: 10 },
				}),
			}),
		)
		return alerts
	})

/** Six more open incidents of the seeded page's rule, each with a queued trigger: one digest of seven. */
const seedDigestRows = (testDb: TestDb) =>
	Effect.forEach(
		Arr.range(1, 6),
		(index) =>
			Effect.promise(() =>
				executeSql(
					testDb,
					`with page as (select * from alert_delivery_events where id = $1)
					 , incident as (
					   insert into alert_incidents (
					     id, org_id, rule_id, incident_key, rule_name, group_key, signal_type,
					     severity, status, comparator, threshold, first_triggered_at,
					     last_triggered_at, dedupe_key, created_at, updated_at
					   ) select $2, org_id, rule_id, $2, 'Rule', $3, 'error_rate', 'critical', 'open',
					     'gt', 5, now(), now(), $2, now(), now() from page
					   returning id
					 )
					 insert into alert_delivery_events (
					   id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type,
					   attempt_number, status, scheduled_at, payload_json, created_at, updated_at
					 ) select $4, org_id, $2, rule_id, destination_id, $3, 'trigger', 1, 'queued',
					   scheduled_at, payload_json, created_at, updated_at from page`,
					[
						"00000000-0000-4000-8000-000000000502",
						`00000000-0000-4000-8000-00000000060${index}`,
						`digest-${index}`,
						`00000000-0000-4000-8000-00000000070${index}`,
					],
				),
			),
		{ discard: true },
	)

const emailDestination = (
	alerts: Alerts,
	orgId: ReturnType<typeof asOrgId>,
	userId: ReturnType<typeof asUserId>,
) =>
	alerts.createDestination(
		orgId,
		userId,
		adminGrants,
		new EmailAlertDestinationConfig({
			type: "email",
			name: "On-call inbox",
			enabled: true,
			memberUserIds: [asUserId("user_ops"), asUserId("user_oncall"), asUserId("user_lead")],
		}),
	)

describe("AlertsService delivery races", () => {
	it.effect("an email that outlasts its lease reaches each member once", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<string> = []
		// The email provider is slow: each member's send takes 14s, three members in a row.
		const slowEmail = {
			...stubEmailService(),
			send: (to: string) =>
				Effect.sleep(Duration.seconds(14)).pipe(Effect.andThen(Effect.sync(() => sent.push(to)))),
		}
		// A second instance (its own workerId) that drains on the same database and clock.
		const otherWorkerTick = Effect.flatMap(alertServices, (alerts) => alerts.runSchedulerTick()).pipe(
			Effect.provide(makeLayer(testDb, warehouse(), {}, slowEmail)),
		)

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* seedQueuedPage(testDb, "lease", emailDestination)
			const first = yield* Effect.forkChild(alerts.runSchedulerTick())
			// One second at a time, so the first worker claims early in its tick (about 4s in, after
			// evaluating) and is still emailing its last member (until about 46s) when its lease ends.
			yield* Effect.forEach(Arr.range(1, 40), () => TestClock.adjust(Duration.seconds(1)))
			const second = yield* Effect.forkChild(otherWorkerTick)
			yield* Effect.forEach(Arr.range(1, 120), () => TestClock.adjust(Duration.seconds(1)))
			yield* Fiber.join(first)
			yield* Fiber.join(second)
			assert.deepStrictEqual(Arr.sort(sent, Order.String), [
				"lead@acme.test",
				"oncall@acme.test",
				"ops@acme.test",
			])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, slowEmail)))
	})

	it.effect("a digest email that outlasts its lease reaches each member once", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<string> = []
		const slowEmail = {
			...stubEmailService(),
			send: (to: string) =>
				Effect.sleep(Duration.seconds(14)).pipe(Effect.andThen(Effect.sync(() => sent.push(to)))),
		}
		const otherWorkerTick = Effect.flatMap(alertServices, (alerts) => alerts.runSchedulerTick()).pipe(
			Effect.provide(makeLayer(testDb, warehouse(), {}, slowEmail)),
		)

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* seedQueuedPage(testDb, "digest_lease", emailDestination)
			yield* seedDigestRows(testDb)
			const first = yield* Effect.forkChild(alerts.runSchedulerTick())
			// The digest goes to three members at 14s each, past the lease, while a second worker drains.
			yield* Effect.forEach(Arr.range(1, 40), () => TestClock.adjust(Duration.seconds(1)))
			const second = yield* Effect.forkChild(otherWorkerTick)
			yield* Effect.forEach(Arr.range(1, 120), () => TestClock.adjust(Duration.seconds(1)))
			yield* Fiber.join(first)
			yield* Fiber.join(second)
			assert.deepStrictEqual(Arr.sort(sent, Order.String), [
				"lead@acme.test",
				"oncall@acme.test",
				"ops@acme.test",
			])
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, slowEmail)))
	})

	// AlertDeliveryLease / BuggyRenewalLapse needs two refusals. Here it takes three because
	// the test clock gives a failed write no duration, so after two the third renewal lands in time.
	it.effect(
		"a worker that cannot renew its claim stops emailing before another worker can take over",
		() => {
			const refusals = 3
			const testDb = createTestDb(trackedDbs)
			const sent: Array<string> = []
			const slowEmail = {
				...stubEmailService(),
				send: (to: string) =>
					Effect.sleep(Duration.seconds(14)).pipe(Effect.andThen(Effect.sync(() => sent.push(to)))),
			}
			const otherWorkerTick = Effect.flatMap(alertServices, (alerts) => alerts.runSchedulerTick()).pipe(
				Effect.provide(makeLayer(testDb, warehouse(), {}, slowEmail)),
			)

			return Effect.gen(function* () {
				yield* TestClock.setTime(fixedTime)
				const alerts = yield* seedQueuedPage(testDb, "renewal", emailDestination)
				// The holder's renewal writes are refused (same worker, same row, only the lease moves);
				// claims and every other write go through.
				yield* Effect.promise(() => executeSql(testDb, "CREATE SEQUENCE renewal_refusals", []))
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE FUNCTION refuse_renewals() RETURNS trigger AS $$
					 BEGIN
					   IF OLD.status = 'processing' AND NEW.status = 'processing'
					      AND NEW.claimed_by = OLD.claimed_by
					      AND NEW.claim_expires_at IS DISTINCT FROM OLD.claim_expires_at
					      AND nextval('renewal_refusals') <= ${refusals} THEN
					     RAISE EXCEPTION 'renewal refused';
					   END IF;
					   RETURN NEW;
					 END $$ LANGUAGE plpgsql`,
						[],
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE TRIGGER refuse_renewals BEFORE UPDATE ON alert_delivery_events
					 FOR EACH ROW EXECUTE FUNCTION refuse_renewals()`,
						[],
					),
				)
				const first = yield* Effect.forkChild(alerts.runSchedulerTick())
				yield* Effect.forEach(Arr.range(1, 40), () => TestClock.adjust(Duration.seconds(1)))
				const second = yield* Effect.forkChild(otherWorkerTick)
				yield* Effect.forEach(Arr.range(1, 120), () => TestClock.adjust(Duration.seconds(1)))
				yield* Fiber.join(first)
				yield* Fiber.join(second)
				// The first member was emailed before the claim ran low; the second is cut off and the
				// third never started. Nobody is emailed twice, and the row says who was not reached.
				assert.deepStrictEqual(sent, ["ops@acme.test"])
				const row = yield* Effect.promise(() =>
					queryFirstRow<{ status: string; provider_message: string | null }>(
						testDb,
						"select status, provider_message from alert_delivery_events where delivery_key = $1",
						[DELIVERY_KEY],
					),
				)
				assert.strictEqual(row?.status, "success")
				assert.match(
					row?.provider_message ?? "",
					/^Emailed 1 of 3 members; failed: oncall@acme\.test/,
				)
			}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, slowEmail)))
		},
	)

	// A digest the guard stops before anyone receives it spends no attempt: its rows stay claimed and
	// the next claim after the lease sends the digest, still on attempt 1.
	it.effect("a digest stopped for its lease keeps its attempt and is sent by the next claim", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<string> = []
		const pace = { slow: true }
		// The first send outlasts the stop point while every renewal is refused.
		const email = {
			...stubEmailService(),
			send: (to: string) =>
				Effect.sleep(Duration.seconds(pace.slow ? 30 : 1)).pipe(
					Effect.andThen(Effect.sync(() => sent.push(to))),
				),
		}
		const rows = () =>
			Effect.promise(() =>
				testDb.pglite.query<{ status: string; attempt_number: number }>(
					"select status, attempt_number from alert_delivery_events order by delivery_key",
				),
			).pipe(Effect.map((result) => result.rows))

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* seedQueuedPage(testDb, "digest_stop", emailDestination)
			yield* seedDigestRows(testDb)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE FUNCTION refuse_renewals() RETURNS trigger AS $$
					 BEGIN
					   IF OLD.status = 'processing' AND NEW.status = 'processing'
					      AND NEW.claimed_by = OLD.claimed_by
					      AND NEW.claim_expires_at IS DISTINCT FROM OLD.claim_expires_at THEN
					     RAISE EXCEPTION 'renewal refused';
					   END IF;
					   RETURN NEW;
					 END $$ LANGUAGE plpgsql`,
					[],
				),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE TRIGGER refuse_renewals BEFORE UPDATE ON alert_delivery_events
					 FOR EACH ROW EXECUTE FUNCTION refuse_renewals()`,
					[],
				),
			)
			const first = yield* Effect.forkChild(alerts.runSchedulerTick())
			yield* Effect.forEach(Arr.range(1, 60), () => TestClock.adjust(Duration.seconds(1)))
			yield* Fiber.join(first)

			assert.deepStrictEqual(sent, [])
			const stopped = yield* rows()
			assert.lengthOf(stopped, 7)
			assert.isTrue(
				Arr.every(stopped, (row) => row.status === "processing" && row.attempt_number === 1),
			)

			yield* Effect.promise(() =>
				executeSql(testDb, "DROP TRIGGER refuse_renewals ON alert_delivery_events", []),
			)
			pace.slow = false
			const second = yield* Effect.forkChild(alerts.runSchedulerTick())
			yield* Effect.forEach(Arr.range(1, 30), () => TestClock.adjust(Duration.seconds(1)))
			yield* Fiber.join(second)

			assert.deepStrictEqual(Arr.sort(sent, Order.String), [
				"lead@acme.test",
				"oncall@acme.test",
				"ops@acme.test",
			])
			const landed = yield* rows()
			assert.lengthOf(landed, 7)
			assert.isTrue(Arr.every(landed, (row) => row.status === "success" && row.attempt_number === 1))
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), {}, email)))
	})

	it.effect("a page whose success write fails once is not sent again", () => {
		const testDb = createTestDb(trackedDbs)
		let sends = 0
		const fetchImpl = (async () => {
			sends += 1
			return new Response("ok", { status: 200 })
		}) as typeof fetch

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* seedQueuedPage(testDb, "finalize", createWebhookDestination)
			// A transient blip: the first success write for the page is refused, later ones go through.
			// A sequence survives the aborted statement, so the refusal happens exactly once.
			yield* Effect.promise(() => executeSql(testDb, "CREATE SEQUENCE race_refusals", []))
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE FUNCTION refuse_race_success_once() RETURNS trigger AS $$
					 BEGIN
					   IF NEW.delivery_key = '${DELIVERY_KEY}' AND NEW.status = 'success'
					      AND nextval('race_refusals') = 1 THEN
					     RAISE EXCEPTION 'delivery write refused';
					   END IF;
					   RETURN NEW;
					 END $$ LANGUAGE plpgsql`,
					[],
				),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE TRIGGER refuse_race_success_once BEFORE UPDATE ON alert_delivery_events
					 FOR EACH ROW EXECUTE FUNCTION refuse_race_success_once()`,
					[],
				),
			)
			yield* alerts.runSchedulerTick()
			// Past the longest retry backoff (15 min), with the incident still open.
			yield* TestClock.adjust(Duration.minutes(20))
			yield* alerts.runSchedulerTick()
			assert.strictEqual(sends, 1)
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), { fetch: fetchImpl })))
	})

	it.effect("a page whose destination credentials cannot be read for a while is still delivered", () => {
		const testDb = createTestDb(trackedDbs)
		let sends = 0
		const fetchImpl = (async () => {
			sends += 1
			return new Response("ok", { status: 200 })
		}) as typeof fetch

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* seedQueuedPage(testDb, "decrypt", createWebhookDestination)
			// A deploy that cannot read the stored secret, rolled back before the next attempt.
			const stored = yield* Effect.promise(() =>
				queryFirstRow<{ id: string; secret_ciphertext: string }>(
					testDb,
					"select id, secret_ciphertext from alert_destinations limit 1",
					[],
				),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"update alert_destinations set secret_ciphertext = 'garbage' where id = $1",
					[stored?.id],
				),
			)
			yield* alerts.runSchedulerTick()
			assert.strictEqual(sends, 0)
			yield* Effect.promise(() =>
				executeSql(testDb, "update alert_destinations set secret_ciphertext = $1 where id = $2", [
					stored?.secret_ciphertext,
					stored?.id,
				]),
			)
			yield* TestClock.adjust(Duration.minutes(5))
			yield* alerts.runSchedulerTick()
			assert.strictEqual(sends, 1)
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), { fetch: fetchImpl })))
	})

	it.effect("a page whose retry cannot be queued once is still delivered", () => {
		const testDb = createTestDb(trackedDbs)
		let sends = 0
		// The provider is down for the first send only.
		const fetchImpl = (async () => {
			sends += 1
			return new Response("unavailable", { status: sends === 1 ? 503 : 200 })
		}) as typeof fetch

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* seedQueuedPage(testDb, "retry_insert", createWebhookDestination)
			// A blip between marking the attempt failed and queueing its retry: the first insert of
			// attempt 2 is refused.
			yield* Effect.promise(() => executeSql(testDb, "CREATE SEQUENCE retry_refusals", []))
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE FUNCTION refuse_retry_once() RETURNS trigger AS $$
					 BEGIN
					   IF NEW.delivery_key = '${DELIVERY_KEY}' AND NEW.attempt_number = 2
					      AND nextval('retry_refusals') = 1 THEN
					     RAISE EXCEPTION 'retry insert refused';
					   END IF;
					   RETURN NEW;
					 END $$ LANGUAGE plpgsql`,
					[],
				),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE TRIGGER refuse_retry_once BEFORE INSERT ON alert_delivery_events
					 FOR EACH ROW EXECUTE FUNCTION refuse_retry_once()`,
					[],
				),
			)
			yield* alerts.runSchedulerTick()
			yield* TestClock.adjust(Duration.minutes(20))
			yield* alerts.runSchedulerTick()
			yield* TestClock.adjust(Duration.minutes(20))
			yield* alerts.runSchedulerTick()
			const delivered = yield* Effect.promise(() =>
				queryFirstRow<{ count: number }>(
					testDb,
					"select count(*)::int as count from alert_delivery_events where delivery_key = $1 and status = 'success'",
					[DELIVERY_KEY],
				),
			)
			assert.strictEqual(delivered?.count, 1)
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), { fetch: fetchImpl })))
	})

	it.effect(
		"a page sent while a flap-suppressed incident resolves gets its all-clear, and only there",
		() => {
			const testDb = createTestDb(trackedDbs)
			const metricRows = (errorRate: number) => [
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
			const events: Array<string> = []
			const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const target = new URL(input instanceof Request ? input.url : input).pathname
				events.push(`${target} ${new Headers(init?.headers).get("x-maple-event-type") ?? "unknown"}`)
				return new Response("ok", { status: 200 })
			}) as typeof fetch
			// Armed for one evaluation: a second worker drains the waiting page after this tick read
			// the incident (still "told nobody") and before it resolves it.
			let interleave: Effect.Effect<void> | null = null
			const state = { tracesAggregateRows: metricRows(10) }
			const stub: WarehouseQueryServiceApi = makeWarehouseStub({
				get tracesAggregateRows() {
					return state.tracesAggregateRows
				},
				beforeQuery: () => {
					const run = interleave
					interleave = null
					return run ?? Effect.void
				},
			})
			const otherWorkerTick = Effect.flatMap(alertServices, (alerts) => alerts.runSchedulerTick()).pipe(
				Effect.provide(makeLayer(testDb, warehouse(), { fetch: fetchImpl })),
				Effect.orDie,
				Effect.asVoid,
			)

			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_race_flap")
				const userId = asUserId("user_race_flap")
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				// Paged by an escalation step, not by the rule.
				const escalationTarget = yield* alerts.createDestination(
					orgId,
					userId,
					adminGrants,
					new WebhookAlertDestinationConfig({
						type: "webhook",
						name: "Escalation webhook",
						enabled: true,
						url: "https://example.com/escalation",
						signingSecret: "webhook-secret",
					}),
				)
				yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				// Two breaching checks open the incident.
				yield* alerts.runSchedulerTick()
				yield* TestClock.adjust(Duration.minutes(1))
				yield* alerts.runSchedulerTick()
				const incident = yield* Effect.promise(() =>
					queryFirstRow<{ id: string; ruleId: string }>(
						testDb,
						`select id, rule_id as "ruleId" from alert_incidents where org_id = $1 and status = 'open'`,
						[orgId],
					),
				)
				assert.isDefined(incident)
				const incidentId = incident?.id ?? ""
				// Make it a flap reopen that paged nobody: an inherited anchor, nothing delivered.
				yield* Effect.promise(() =>
					executeSql(testDb, "delete from alert_delivery_events where incident_id = $1", [
						incidentId,
					]),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						"update alert_incidents set last_delivered_event_type = null, last_notified_at = $2 where id = $1",
						[
							incidentId,
							DateTime.toDateUtc(DateTime.makeUnsafe(DEFAULT_CLOCK_EPOCH_MS - 600_000)),
						],
					),
				)
				state.tracesAggregateRows = metricRows(0.5)
				yield* TestClock.adjust(Duration.minutes(1))
				yield* alerts.runSchedulerTick()
				// A page for the still-open incident (an escalation step, say) waits to go out.
				const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
				yield* Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: "00000000-0000-4000-8000-000000000503",
						orgId,
						incidentId,
						ruleId: incident?.ruleId ?? "",
						destinationId: escalationTarget.id,
						deliveryKey: "flap-page",
						eventType: "trigger",
						attemptNumber: 1,
						status: "queued",
						scheduledAt: now,
						payloadJson: JSON.stringify({
							eventType: "trigger",
							incidentId,
							incidentStatus: "open",
							dedupeKey: "flap-page",
							observed: { value: 9, sampleCount: 10 },
						}),
					}),
				)
				events.length = 0
				yield* TestClock.adjust(Duration.minutes(1))
				interleave = otherWorkerTick
				yield* alerts.runSchedulerTick()
				yield* TestClock.adjust(Duration.minutes(1))
				yield* alerts.runSchedulerTick()
				const status = yield* Effect.promise(() =>
					queryFirstRow<{ status: string }>(
						testDb,
						"select status from alert_incidents where id = $1",
						[incidentId],
					),
				)
				assert.strictEqual(status?.status, "resolved")
				// The rule's own destination was never paged for this incident, so it hears nothing.
				assert.deepStrictEqual(events, ["/escalation trigger", "/escalation resolve"])
			}).pipe(Effect.provide(makeLayer(testDb, stub, { fetch: fetchImpl })))
		},
	)
})

describe("AlertsService hand resolve of an incident that told nobody", () => {
	const incidentId = "00000000-0000-4000-8000-000000000511"
	const dana: AlertIncidentActor = { userId: asUserId("user_dana"), name: "Dana Kim", source: "web" }

	/** A flap reopen that paged nobody, with an escalation page to another webhook that may have landed. */
	const run = (pageLanded: boolean) => {
		const testDb = createTestDb(trackedDbs)
		const events: Array<string> = []
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const target = new URL(input instanceof Request ? input.url : input).pathname
			events.push(`${target} ${new Headers(init?.headers).get("x-maple-event-type") ?? "unknown"}`)
			return new Response("ok", { status: 200 })
		}) as typeof fetch

		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const orgId = asOrgId(`org_hand_flap_${pageLanded}`)
			const userId = asUserId(`user_hand_flap_${pageLanded}`)
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const escalationTarget = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new WebhookAlertDestinationConfig({
					type: "webhook",
					name: "Escalation webhook",
					enabled: true,
					url: "https://example.com/escalation",
					signingSecret: "webhook-secret",
				}),
			)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`insert into alert_incidents (
					   id, org_id, rule_id, incident_key, rule_name, group_key, signal_type,
					   severity, status, comparator, threshold, first_triggered_at,
					   last_triggered_at, dedupe_key, last_delivered_event_type, last_notified_at,
					   created_at, updated_at
					 ) values (
					   $1, $2, $3, $1, 'Rule', '__total__', 'error_rate', 'critical', 'open',
					   'gt', 5, $4, $4, 'hand-flap', null, $5, $4, $4
					 )`,
					[
						incidentId,
						orgId,
						rule.id,
						DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime - 120_000)),
						DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime - 600_000)),
					],
				),
			)
			if (pageLanded) {
				// Landed at the provider; the worker has not yet stamped the incident.
				yield* Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: "00000000-0000-4000-8000-000000000512",
						orgId,
						incidentId,
						ruleId: rule.id,
						destinationId: escalationTarget.id,
						deliveryKey: "hand-flap-page",
						eventType: "trigger",
						attemptNumber: 1,
						status: "success",
						scheduledAt: fixedTime - 1_000,
						payloadJson: JSON.stringify({
							eventType: "trigger",
							incidentId,
							dedupeKey: "hand-flap",
						}),
					}),
				)
			}
			events.length = 0
			yield* alerts.resolveIncident(orgId, Schema.decodeSync(AlertIncidentId)(incidentId), dana)
			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()
			return events
		}).pipe(Effect.provide(makeLayer(testDb, warehouse(), { fetch: fetchImpl })))
	}

	it.effect("sends the all-clear only where a page landed before the resolve", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* run(true), ["/escalation resolve"])
		}),
	)

	it.effect("sends no all-clear when no page went out", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* run(false), [])
		}),
	)
})
