/**
 * What an acknowledgement reaches beyond the incident row: the PagerDuty acknowledgements it
 * queues, and the chat card it redraws.
 */
import { afterEach, assert, describe, it } from "@effect/vitest"
import { AlertIncidentId, AlertRuleId, OrgId } from "@maple/domain/http"
import { Effect, Layer, Option, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { AlertChatCardService } from "./AlertChatCardService"
import { AlertIncidentAckService, type AlertIncidentActor } from "./AlertIncidentAckService"

const ORG = Schema.decodeSync(OrgId)("org_ack_chat")
const RULE = Schema.decodeSync(AlertRuleId)("00000000-0000-4000-8000-000000000030")
const INCIDENT = Schema.decodeSync(AlertIncidentId)("00000000-0000-4000-8000-000000000031")
const RESOLVED = Schema.decodeSync(AlertIncidentId)("00000000-0000-4000-8000-000000000032")

const PD_RULE = "00000000-0000-4000-8000-0000000000d1"
const PD_DISABLED = "00000000-0000-4000-8000-0000000000d2"
const CHAT_DEST = "00000000-0000-4000-8000-0000000000d3"
const PD_PRIOR = "00000000-0000-4000-8000-0000000000d4"
const PD_UNRELATED = "00000000-0000-4000-8000-0000000000d5"

const MESSAGE_TS = "1762400000.000100"

const sam: AlertIncidentActor = { userId: null, name: "sam", source: "slack" }

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const makeLayer = (testDb: TestDb) =>
	Layer.mergeAll(
		Layer.effect(AlertIncidentAckService, AlertIncidentAckService.make),
		AlertChatCardService.layer,
	).pipe(Layer.provide(testDb.layer))

const destination = (id: string, name: string, type: string, enabled: boolean) =>
	`('${id}', '${ORG}', '${name}', '${type}', ${enabled}, '{}', '', '', '', now(), now(), 'u', 'u')`

const seed = (testDb: TestDb) =>
	Effect.promise(async () => {
		await executeSql(
			testDb,
			`INSERT INTO alert_destinations
			   (id, org_id, name, type, enabled, config_json, secret_ciphertext, secret_iv, secret_tag,
			    created_at, updated_at, created_by, updated_by)
			 VALUES ${Arr.join(
					[
						destination(PD_RULE, "On-call", "pagerduty", true),
						destination(PD_DISABLED, "Old on-call", "pagerduty", false),
						destination(CHAT_DEST, "#alerts", "chat", true),
						destination(PD_PRIOR, "Former on-call", "pagerduty", true),
						destination(PD_UNRELATED, "Other team", "pagerduty", true),
					],
					", ",
				)}`,
		)
		await executeSql(
			testDb,
			`INSERT INTO alert_rules
			   (id, org_id, name, severity, signal_type, comparator, threshold, window_minutes,
			    destination_ids_json, thresholds_json, reducer, no_data_behavior, created_at, updated_at, created_by, updated_by)
			 VALUES ($1, $2, 'Checkout errors', 'warning', 'error_rate', 'gt', 5, 5, $3::jsonb, jsonb_build_array(jsonb_build_object('severity','warning','value',5,'upper',null,'recoveryValue',null,'destinationIds',$3::jsonb)),
			    'avg', 'skip', now(), now(), 'u', 'u')`,
			[RULE, ORG, JSON.stringify([PD_RULE, PD_DISABLED, CHAT_DEST])],
		)
		await executeSql(
			testDb,
			`INSERT INTO alert_incidents
			   (id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
			    comparator, threshold, first_triggered_at, last_triggered_at, resolved_at,
			    dedupe_key, created_at, updated_at)
			 VALUES
			   ($1, $3, $4, 'k-open', 'Checkout errors', 'checkout', 'error_rate', 'warning', 'open',
			    'gt', 5, '2026-11-06T09:00:00Z', '2026-11-06T09:10:00Z', null, 'd-open', now(), now()),
			   ($2, $3, $4, 'k-res', 'Checkout errors', 'checkout', 'error_rate', 'warning', 'resolved',
			    'gt', 5, '2026-11-06T08:00:00Z', '2026-11-06T08:10:00Z', '2026-11-06T08:20:00Z', 'd-res', now(), now())`,
			[INCIDENT, RESOLVED, ORG, RULE],
		)
		const payload = JSON.stringify({
			eventType: "trigger",
			incidentId: INCIDENT,
			dedupeKey: "d-open",
			rule: {
				name: "Checkout errors",
				severity: "warning",
				signalType: "error_rate",
				windowMinutes: 5,
			},
			observed: { value: 7.5, sampleCount: 1200 },
			template: null,
			chart: null,
			linkUrl: `https://app.maple.dev/alerts/incidents/${INCIDENT}`,
			chatUrl: `https://app.maple.dev/alerts/rules/${RULE}`,
		})
		// The card the channel got, a page the former on-call destination got, and a page to the
		// rule's on-call that is still waiting to go out.
		await executeSql(
			testDb,
			`INSERT INTO alert_delivery_events
			   (id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type, attempt_number,
			    status, scheduled_at, attempted_at, provider_reference, payload_json, created_at, updated_at)
			 VALUES
			   ('00000000-0000-4000-8000-0000000000e1', $1, $2, $3, $4, 'k1', 'trigger', 1, 'success',
			    '2026-11-06T09:00:00Z', '2026-11-06T09:00:01Z', $5, $6::jsonb, now(), now()),
			   ('00000000-0000-4000-8000-0000000000e2', $1, $2, $3, $7, 'k2', 'trigger', 1, 'success',
			    '2026-11-06T09:00:00Z', '2026-11-06T09:00:01Z', 'd-open', $6::jsonb, now(), now()),
			   ('00000000-0000-4000-8000-0000000000e3', $1, $2, $3, $8, 'k3', 'trigger', 2, 'queued',
			    '2026-11-06T09:05:00Z', null, null, $6::jsonb, now(), now())`,
			[ORG, INCIDENT, RULE, CHAT_DEST, MESSAGE_TS, payload, PD_PRIOR, PD_RULE],
		)
	})

describe("PagerDuty acknowledgement scheduling", () => {
	it.effect("queues each distinct ack immediately despite tied and backwards clocks", () => {
		const testDb = createTestDb(createdDbs)
		return Effect.gen(function* () {
			yield* seed(testDb)
			const acks = yield* AlertIncidentAckService
			const start = 1_800_000_000_000
			yield* TestClock.setTime(start)
			yield* acks.acknowledge(ORG, INCIDENT, sam)
			const rollback = start - 60_000
			yield* TestClock.setTime(rollback)
			for (const expected of [2, 3]) {
				yield* acks.unacknowledge(ORG, INCIDENT, sam)
				yield* acks.acknowledge(ORG, INCIDENT, sam)
				assert.isFalse((yield* acks.acknowledge(ORG, INCIDENT, sam)).changed)
				const rows = yield* Effect.promise(() =>
					queryFirstRow<{ total: number; due: number; keys: number }>(
						testDb,
						`SELECT count(*)::int AS total,
						        count(*) FILTER (WHERE scheduled_at = to_timestamp($3))::int AS due,
						        count(DISTINCT delivery_key)::int AS keys
						   FROM alert_delivery_events
						  WHERE incident_id = $1 AND destination_id = $2
						    AND event_type = 'acknowledge' AND status = 'queued'`,
						[INCIDENT, PD_PRIOR, rollback / 1000],
					),
				)
				assert.deepStrictEqual(rows, { total: expected, due: expected - 1, keys: expected })
			}
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})

describe("redrawing the chat card an ack was clicked on", () => {
	it.effect("redraws a product org's card under the product its alert was sent for", () => {
		const testDb = createTestDb(createdDbs)
		return Effect.gen(function* () {
			yield* seed(testDb)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE alert_delivery_events SET payload_json = payload_json || '{"product":{"name":"Acme"}}'::jsonb`,
				),
			)
			yield* (yield* AlertIncidentAckService).acknowledge(ORG, INCIDENT, sam)
			const card = Option.getOrUndefined(
				yield* (yield* AlertChatCardService).cardForMessage(ORG, INCIDENT, MESSAGE_TS),
			)?.[0]
			assert.strictEqual(card?.kind, "alert")
			if (card?.kind !== "alert") return
			assert.strictEqual(card.links[0]?.label, "Open in Acme")
			assert.strictEqual(card.footer[0], "Acme Alerts")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("finds no card for a message Maple did not post for that incident or org", () => {
		const testDb = createTestDb(createdDbs)
		return Effect.gen(function* () {
			yield* seed(testDb)
			const cards = yield* AlertChatCardService
			const otherOrg = Schema.decodeSync(OrgId)("org_someone_else")

			assert.isTrue(Option.isNone(yield* cards.cardForMessage(ORG, INCIDENT, "1762400000.999999")))
			assert.isTrue(Option.isNone(yield* cards.cardForMessage(ORG, RESOLVED, MESSAGE_TS)))
			assert.isTrue(Option.isNone(yield* cards.cardForMessage(otherOrg, INCIDENT, MESSAGE_TS)))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})

it.effect("a failed late-page ack cannot absorb a user re-ack at the same millisecond", () => {
	const testDb = createTestDb(createdDbs)
	return Effect.gen(function* () {
		yield* seed(testDb)
		const acks = yield* AlertIncidentAckService
		const start = 1_800_000_000_000
		yield* TestClock.setTime(start)
		yield* acks.acknowledge(ORG, INCIDENT, sam)
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`
insert into alert_delivery_events
(id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type, attempt_number,
status, scheduled_at, attempted_at, payload_json, created_at, updated_at)
select gen_random_uuid()::text, org_id, incident_id, rule_id, destination_id, $1, 'acknowledge', 1,
'failed', scheduled_at, scheduled_at, payload_json, created_at, updated_at
from alert_delivery_events where destination_id=$2 and event_type='acknowledge'`,
				[`${INCIDENT}:${PD_PRIOR}:acknowledge:${start + 2}`, PD_PRIOR],
			),
		)
		yield* acks.unacknowledge(ORG, INCIDENT, sam)
		yield* acks.acknowledge(ORG, INCIDENT, sam)
		const counts = yield* Effect.promise(() =>
			queryFirstRow<{ queued: number; failed: number }>(
				testDb,
				`select count(*) filter(where status='queued')::int as queued, count(*) filter(where status='failed')::int as failed
from alert_delivery_events where destination_id=$1 and event_type='acknowledge'`,
				[PD_PRIOR],
			),
		)
		assert.deepStrictEqual(counts, { queued: 2, failed: 1 })
	}).pipe(Effect.provide(makeLayer(testDb)))
})
