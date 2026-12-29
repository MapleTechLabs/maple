// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
import {
	AlertRuleUpsertRequest,
	PagerDutyAlertDestinationConfig,
	WebhookAlertDestinationConfig,
	type AlertDestinationId,
	type AlertThreshold,
	type OrgId,
	type UserId,
} from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { DateTime, Array as Arr, Clock, Duration, Effect, Option, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { DELETED_RULE_IN_FLIGHT_DELAY_MS } from "@maple/backend-notifications/delivery/deleted-rule-resolve"
import {
	type AlertServices,
	DEFAULT_CLOCK_EPOCH_MS,
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	emptyWarehouseRows,
	insertDeliveryEventRow,
	makeLayer,
	makeWarehouseStub,
	tracesRow,
} from "./alerts-service-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const errorRateRows = (errorRate: number): ReadonlyArray<Record<string, unknown>> => [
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

/** `trigger team` per webhook request, in send order. */
const recordingFetch = (requests: Array<string>) =>
	(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input)
		requests.push(
			`${new Headers(init?.headers).get("x-maple-event-type")} ${Str.replace("https://example.com/", "")(url)}`,
		)
		return new Response("ok", { status: 200 })
	}) as typeof fetch

const requestBodyText = (body: RequestInit["body"]): string =>
	body instanceof Uint8Array ? new TextDecoder().decode(body) : typeof body === "string" ? body : ""

const tick = (alerts: AlertServices, minutes = 1) =>
	Effect.gen(function* () {
		yield* TestClock.adjust(Duration.minutes(minutes))
		yield* alerts.runSchedulerTick()
	})

const ticks = (alerts: AlertServices, minutes: number) =>
	Effect.forEach(Arr.range(1, minutes), () => tick(alerts), { discard: true })

/** Every insert of an `eventType` delivery row fails, as a database blip would, until the drop runs. */
const refuseDeliveryInserts = (
	testDb: TestDb,
	eventType: "trigger" | "renotify" | "resolve" | "acknowledge",
) =>
	Effect.gen(function* () {
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`CREATE OR REPLACE FUNCTION refuse_delivery_insert() RETURNS trigger AS $$
				 BEGIN
				   IF NEW.event_type = TG_ARGV[0] THEN RAISE EXCEPTION 'delivery insert refused'; END IF;
				   RETURN NEW;
				 END $$ LANGUAGE plpgsql`,
				[],
			),
		)
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`CREATE TRIGGER refuse_delivery_insert BEFORE INSERT ON alert_delivery_events
				 FOR EACH ROW EXECUTE FUNCTION refuse_delivery_insert('${eventType}')`,
				[],
			),
		)
	})

const restoreDeliveryInserts = (testDb: TestDb) =>
	Effect.promise(() =>
		executeSql(testDb, "DROP TRIGGER IF EXISTS refuse_delivery_insert ON alert_delivery_events", []),
	)

const countDeliveries = (testDb: TestDb, eventType: string) =>
	Effect.promise(() =>
		queryFirstRow<{ count: number }>(
			testDb,
			"select count(*)::int as count from alert_delivery_events where event_type = $1",
			[eventType],
		),
	).pipe(Effect.map((row) => row?.count ?? 0))

const webhook = (alerts: AlertServices, orgId: OrgId, userId: UserId, name: string) =>
	alerts.createDestination(
		orgId,
		userId,
		adminGrants,
		new WebhookAlertDestinationConfig({
			type: "webhook",
			name,
			enabled: true,
			url: `https://example.com/${name}`,
			signingSecret: `${name}-secret`,
		}),
	)

const tier = (
	severity: AlertThreshold["severity"],
	value: number,
	destinationIds: ReadonlyArray<AlertDestinationId>,
): AlertThreshold => ({
	severity,
	value,
	upper: null,
	recoveryValue: null,
	destinationIds,
	escalationChainId: null,
})

const tieredRule = (thresholds: Arr.NonEmptyReadonlyArray<AlertThreshold>, renotifyIntervalMinutes: number) =>
	new AlertRuleUpsertRequest({
		name: "Checkout error rate",
		enabled: true,
		serviceNames: ["checkout"],
		signalType: "error_rate",
		comparator: "gt",
		thresholds,
		windowMinutes: 5,
		minimumSampleCount: 10,
		consecutiveBreachesRequired: 2,
		consecutiveHealthyRequired: 2,
		renotifyIntervalMinutes,
	})

describe("AlertsService flap suppression", () => {
	it.effect("pages a reopen above the severity the earlier incident reached", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_flap_severity")
			const userId = asUserId("user_flap_severity")
			const team = yield* webhook(alerts, orgId, userId, "team")
			const pager = yield* webhook(alerts, orgId, userId, "pager")
			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				tieredRule([tier("warning", 5, [team.id]), tier("critical", 20, [pager.id])], 60),
			)

			// A warning opens and resolves: #team hears both.
			yield* ticks(alerts, 2)
			state.tracesAggregateRows = errorRateRows(0.5)
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(requests, ["trigger team", "resolve team"])

			// Minutes later it is back, and critical: the pager has heard nothing yet.
			state.tracesAggregateRows = errorRateRows(30)
			yield* ticks(alerts, 2)
			assert.include(requests, "trigger pager")
		}).pipe(
			Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) })),
		)
	})
})

describe("AlertsService flap suppression after a page that never arrived", () => {
	it.effect("pages a reopen when the earlier incident's own page never got through", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: errorRateRows(10) }
		const delivered: Array<string> = []
		const outage = { triggers: true }
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const event = new Headers(init?.headers).get("x-maple-event-type")
			if (event === "trigger" && outage.triggers) return new Response("down", { status: 503 })
			const url = String(input instanceof Request ? input.url : input)
			delivered.push(`${event} ${Str.replace("https://example.com/", "")(url)}`)
			return new Response("ok", { status: 200 })
		}) as typeof fetch
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_flap_unpaged")
			const userId = asUserId("user_flap_unpaged")
			const team = yield* webhook(alerts, orgId, userId, "team")
			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				tieredRule([tier("critical", 5, [team.id])], 60),
			)

			// The page fails while the incident is open, and the incident resolves on its own.
			yield* ticks(alerts, 2)
			state.tracesAggregateRows = errorRateRows(0.5)
			yield* ticks(alerts, 2)
			assert.notInclude(delivered, "trigger team")

			// It comes back minutes later: nobody has heard of it yet, so this one pages.
			outage.triggers = false
			state.tracesAggregateRows = errorRateRows(10)
			yield* ticks(alerts, 2)
			assert.include(delivered, "trigger team")
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: fetchImpl })))
	})
})

describe("AlertsService flap suppression after an incident that paged nobody", () => {
	it.effect("pages a reopen when the earlier incident's destination was switched off", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_flap_silent")
			const userId = asUserId("user_flap_silent")
			const team = yield* webhook(alerts, orgId, userId, "team")
			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				tieredRule([tier("critical", 5, [team.id])], 60),
			)
			const setEnabled = (enabled: boolean) =>
				alerts.updateDestination(orgId, userId, adminGrants, team.id, { type: "webhook", enabled })

			// Opens and resolves while its only destination is off: no page is even queued.
			yield* setEnabled(false)
			yield* ticks(alerts, 2)
			state.tracesAggregateRows = errorRateRows(0.5)
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(requests, [])

			// Back minutes later with the destination on: nobody has heard of it, so it pages.
			yield* setEnabled(true)
			state.tracesAggregateRows = errorRateRows(10)
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(requests, ["trigger team"])
		}).pipe(
			Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) })),
		)
	})
})

describe("AlertsService flap suppression after a skipped page", () => {
	for (const { scenario, status, message, pages } of [
		{ scenario: "was skipped", status: "skipped", message: "Skipped: off", pages: 2 },
		{
			scenario: "was skipped before the status existed",
			status: "success",
			message: "Skipped: off",
			pages: 2,
		},
		{ scenario: "was delivered", status: "success", message: "Delivered", pages: 1 },
	]) {
		it.effect(`sends ${pages} page(s) across a reopen when the first ${scenario}`, () => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(10) }
			const requests: Array<string> = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_flap_skipped")
				const userId = asUserId("user_flap_skipped")
				const team = yield* webhook(alerts, orgId, userId, "team")
				yield* alerts.createRule(
					orgId,
					userId,
					adminGrants,
					tieredRule([tier("critical", 5, [team.id])], 60),
				)
				yield* ticks(alerts, 2)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						"update alert_delivery_events set status = $1, provider_message = $2 where event_type = 'trigger'",
						[status, message],
					),
				)
				state.tracesAggregateRows = errorRateRows(0.5)
				yield* ticks(alerts, 2)
				state.tracesAggregateRows = errorRateRows(10)
				yield* ticks(alerts, 2)
				assert.lengthOf(
					Arr.filter(requests, (request) => request === "trigger team"),
					pages,
				)
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) }),
				),
			)
		})
	}
})

describe("AlertsService rule deletion", () => {
	it.effect("sends the all-clear to a destination the open incident paged", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_delete_resolve")
			const userId = asUserId("user_delete_resolve")
			const team = yield* webhook(alerts, orgId, userId, "team")
			const rule = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				tieredRule([tier("critical", 5, [team.id])], 60),
			)
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(requests, ["trigger team"])

			yield* alerts.deleteRule(orgId, adminGrants, rule.id)
			yield* tick(alerts)

			assert.deepStrictEqual(requests, ["trigger team", "resolve team"])
			assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 0)
		}).pipe(
			Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) })),
		)
	})

	it.effect("sends nothing when the rule has no open incident", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_delete_quiet")
			const userId = asUserId("user_delete_quiet")
			const team = yield* webhook(alerts, orgId, userId, "team")
			const rule = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				tieredRule([tier("critical", 5, [team.id])], 60),
			)
			yield* ticks(alerts, 2)
			state.tracesAggregateRows = errorRateRows(0.5)
			yield* ticks(alerts, 2)

			yield* alerts.deleteRule(orgId, adminGrants, rule.id)
			yield* tick(alerts)

			assert.deepStrictEqual(requests, ["trigger team", "resolve team"])
		}).pipe(
			Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) })),
		)
	})
})

describe("AlertsService rule deletion with pages in other states", () => {
	interface Sent {
		readonly event: string | null
		readonly destination: string
		readonly body: string
	}

	/** Binds each idempotency key to its first body, as an IETF Idempotency-Key receiver does. */
	interface KeyedReceiver {
		readonly bodies: Map<string, string>
		readonly conflicts: Array<string>
	}
	const keyedReceiver = (): KeyedReceiver => ({ bodies: new Map(), conflicts: [] })

	const capturingFetch = (sent: Array<Sent>, failing: { resolves: boolean }, receiver?: KeyedReceiver) =>
		(async (input: RequestInfo | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers)
			const event = headers.get("x-maple-event-type")
			const key = headers.get("idempotency-key")
			if (receiver !== undefined && key !== null) {
				const first = receiver.bodies.get(key)
				if (first !== undefined && first !== requestBodyText(init?.body)) {
					receiver.conflicts.push(key)
					return new Response("key reused with another body", { status: 422 })
				}
				receiver.bodies.set(key, requestBodyText(init?.body))
			}
			// A failed all-clear may still have landed: only its answer is lost.
			if (event === "resolve" && failing.resolves) return new Response("down", { status: 503 })
			const url = String(input instanceof Request ? input.url : input)
			sent.push({
				event,
				destination: Str.replace("https://example.com/", "")(url),
				body: requestBodyText(init?.body),
			})
			return new Response("ok", { status: 200 })
		}) as typeof fetch

	const openIncidentWith = (testDb: TestDb, names: Arr.NonEmptyReadonlyArray<string>) =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_delete_states")
			const userId = asUserId("user_delete_states")
			const destinations = yield* Effect.forEach(names, (name) => webhook(alerts, orgId, userId, name))
			const first = Arr.headNonEmpty(destinations)
			const rule = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				tieredRule([tier("critical", 5, [first.id])], 60),
			)
			yield* ticks(alerts, 2)
			const incident = yield* Effect.promise(() =>
				queryFirstRow<{ id: string }>(
					testDb,
					"select id from alert_incidents where rule_id = $1 and status = 'open'",
					[rule.id],
				),
			)
			return { alerts, orgId, rule, destinations, incidentId: incident?.id ?? "" }
		})

	const resolveRows = (testDb: TestDb, ruleId: string) =>
		Effect.promise(() =>
			testDb.pglite.query<{ destination_id: string; scheduled_at: Date }>(
				"select destination_id, scheduled_at from alert_delivery_events where rule_id = $1 and event_type = 'resolve' order by destination_id",
				[ruleId],
			),
		).pipe(Effect.map((result) => result.rows))

	it.effect("reaches a destination paged once, however many reminders another got since", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<Sent> = []
		return Effect.gen(function* () {
			const { alerts, orgId, rule, destinations, incidentId } = yield* openIncidentWith(testDb, [
				"team",
				"pager",
			])
			const pager = destinations[1]?.id ?? ""
			// The pager was paged once, long ago; the team has had thousands of reminders since.
			yield* Effect.promise(() =>
				insertDeliveryEventRow(testDb, {
					id: "00000000-0000-4000-8000-0000000007a1",
					orgId,
					incidentId,
					ruleId: rule.id,
					destinationId: pager,
					deliveryKey: "old-pager-page",
					eventType: "trigger",
					attemptNumber: 1,
					status: "success",
					scheduledAt: DEFAULT_CLOCK_EPOCH_MS - 86_400_000,
					payloadJson: JSON.stringify({ rule: { id: rule.id, comparator: "gt" }, incidentId }),
					createdAt: DEFAULT_CLOCK_EPOCH_MS - 86_400_000,
				}),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`insert into alert_delivery_events
					   (id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type,
					    attempt_number, status, scheduled_at, payload_json, created_at, updated_at)
					 select gen_random_uuid()::text, org_id, incident_id, rule_id, destination_id,
					        'reminder-' || n, 'renotify', 1, 'success', scheduled_at, payload_json,
					        created_at + (n || ' seconds')::interval, updated_at
					   from alert_delivery_events, generate_series(1, 2100) as n
					  where rule_id = $1 and event_type = 'trigger' and destination_id <> $2`,
					[rule.id, pager],
				),
			)

			yield* alerts.deleteRule(orgId, adminGrants, rule.id)
			yield* tick(alerts)

			assert.sameMembers(
				Arr.map(
					Arr.filter(sent, (request) => request.event === "resolve"),
					(request) => request.destination,
				),
				["team", "pager"],
			)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: errorRateRows(10) }), {
					fetch: capturingFetch(sent, { resolves: false }),
				}),
			),
		)
	})

	it.effect("sends no all-clear for a post that was skipped, unless an earlier page went out", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<Sent> = []
		return Effect.gen(function* () {
			const { alerts, orgId, rule, destinations, incidentId } = yield* openIncidentWith(testDb, [
				"team",
				"muted",
				"later-muted",
			])
			const page = (index: number, destinationId: string, eventType: string, skipped: boolean) =>
				Effect.promise(async () => {
					const id = `00000000-0000-4000-8000-0000000008a${index}`
					await insertDeliveryEventRow(testDb, {
						id,
						orgId,
						incidentId,
						ruleId: rule.id,
						destinationId,
						deliveryKey: `skipped-case-${index}`,
						eventType,
						attemptNumber: 1,
						status: "success",
						scheduledAt: DEFAULT_CLOCK_EPOCH_MS + index * 1000,
						payloadJson: JSON.stringify({ rule: { id: rule.id, comparator: "gt" }, incidentId }),
						createdAt: DEFAULT_CLOCK_EPOCH_MS + index * 1000,
					})
					if (skipped) {
						await executeSql(
							testDb,
							"update alert_delivery_events set status = 'skipped' where id = $1",
							[id],
						)
					}
				})
			// "muted" only ever had a post that was not made; "later-muted" was paged, then skipped.
			yield* page(1, destinations[1]?.id ?? "", "trigger", true)
			yield* page(2, destinations[2]?.id ?? "", "trigger", false)
			yield* page(3, destinations[2]?.id ?? "", "renotify", true)

			yield* alerts.deleteRule(orgId, adminGrants, rule.id)
			yield* tick(alerts)

			assert.sameMembers(
				Arr.map(
					Arr.filter(sent, (request) => request.event === "resolve"),
					(request) => request.destination,
				),
				["team", "later-muted"],
			)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: errorRateRows(10) }), {
					fetch: capturingFetch(sent, { resolves: false }),
				}),
			),
		)
	})

	it.effect("answers a page still on its way out a minute later, and a waiting one not at all", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<Sent> = []
		return Effect.gen(function* () {
			const { alerts, orgId, rule, destinations, incidentId } = yield* openIncidentWith(testDb, [
				"team",
				"flying",
				"waiting",
			])
			const page = (index: number, status: string) =>
				Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: `00000000-0000-4000-8000-0000000007b${index}`,
						orgId,
						incidentId,
						ruleId: rule.id,
						destinationId: destinations[index]?.id ?? "",
						deliveryKey: `page-${index}`,
						eventType: "trigger",
						attemptNumber: 1,
						status,
						// Not due, so no tick sends the waiting one before the delete.
						scheduledAt: DEFAULT_CLOCK_EPOCH_MS + 3_600_000,
						payloadJson: JSON.stringify({ rule: { id: rule.id, comparator: "gt" }, incidentId }),
					}),
				)
			yield* page(1, "processing")
			yield* page(2, "queued")
			const deletedAt = yield* Clock.currentTimeMillis

			yield* alerts.deleteRule(orgId, adminGrants, rule.id)

			const queued = yield* resolveRows(testDb, rule.id)
			const dueIn = (destinationId: string | undefined) =>
				Arr.map(
					Arr.filter(queued, (row) => row.destination_id === destinationId),
					(row) => row.scheduled_at.getTime() - deletedAt,
				)
			assert.deepStrictEqual(dueIn(destinations[0]?.id), [0])
			assert.deepStrictEqual(dueIn(destinations[1]?.id), [DELETED_RULE_IN_FLIGHT_DELAY_MS])
			assert.deepStrictEqual(dueIn(destinations[2]?.id), [])
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: errorRateRows(10) }), {
					fetch: capturingFetch(sent, { resolves: false }),
				}),
			),
		)
	})

	const linksOf = (body: string | undefined) => {
		const links: { readonly linkUrl?: string; readonly chatUrl?: string } = JSON.parse(body ?? "{}")
		return links
	}

	it.effect("still sends an all-clear that was waiting for a retry when its rule went", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: errorRateRows(10) }
		const sent: Array<Sent> = []
		const failing = { resolves: true }
		const receiver = keyedReceiver()
		return Effect.gen(function* () {
			const { alerts, orgId, rule } = yield* openIncidentWith(testDb, ["team"])
			// The incident resolves, but its all-clear does not get through.
			state.tracesAggregateRows = errorRateRows(0.5)
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(
				Arr.map(sent, (request) => request.event),
				["trigger"],
			)

			yield* alerts.deleteRule(orgId, adminGrants, rule.id)
			failing.resolves = false
			yield* ticks(alerts, 30)

			assert.deepStrictEqual(
				Arr.map(sent, (request) => request.event),
				["trigger", "resolve"],
			)
			// A retry reuses the idempotency key, so it keeps the body the failed attempt sent, links
			// and all, though its incident and rule are gone by now.
			assert.deepStrictEqual(receiver.conflicts, [])
			assert.notMatch(linksOf(sent[1]?.body).linkUrl ?? "", /\/alerts$/)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub(state), {
					fetch: capturingFetch(sent, failing, receiver),
				}),
			),
		)
	})

	it.effect(
		"keeps the body of an all-clear that was on its way out when its rule went, for whoever takes it over",
		() => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(10) }
			const sent: Array<Sent> = []
			const failing = { resolves: true }
			const receiver = keyedReceiver()
			return Effect.gen(function* () {
				const { alerts, orgId, rule } = yield* openIncidentWith(testDb, ["team"])
				state.tracesAggregateRows = errorRateRows(0.5)
				yield* ticks(alerts, 2)
				// The retry is claimed by a worker that then dies: in flight, its claim about to run out.
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`update alert_delivery_events
					    set status = 'processing', claimed_at = scheduled_at, claim_expires_at = scheduled_at
					  where rule_id = $1 and event_type = 'resolve' and status = 'queued'`,
						[rule.id],
					),
				)

				yield* alerts.deleteRule(orgId, adminGrants, rule.id)
				failing.resolves = false
				yield* ticks(alerts, 30)

				// The worker that takes it over resends what may already have landed, under its key.
				const resolve = Arr.findFirst(sent, (request) => request.event === "resolve")
				assert.isTrue(Option.isSome(resolve))
				assert.deepStrictEqual(receiver.conflicts, [])
				assert.notMatch(linksOf(Option.getOrUndefined(resolve)?.body).linkUrl ?? "", /\/alerts$/)
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub(state), {
						fetch: capturingFetch(sent, failing, receiver),
					}),
				),
			)
		},
	)

	it.effect("resends the first body in the retry of an all-clear whose rule went while it was sent", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: errorRateRows(10) }
		const attempts: Array<{ readonly key: string; readonly body: string; readonly landed: boolean }> = []
		/** Run once each, while an all-clear is on the wire; that all-clear then fails. */
		const duringResolve: Array<() => Promise<void>> = []
		const fetchImpl: typeof fetch = async (_input, init) => {
			const headers = new Headers(init?.headers)
			if (headers.get("x-maple-event-type") !== "resolve") {
				return new Response("ok", { status: 200 })
			}
			const attempt = { key: headers.get("idempotency-key") ?? "", body: requestBodyText(init?.body) }
			const run = duringResolve.shift()
			if (run !== undefined) {
				await run()
				attempts.push({ ...attempt, landed: false })
				return new Response("down", { status: 503 })
			}
			attempts.push({ ...attempt, landed: true })
			return new Response("ok", { status: 200 })
		}
		return Effect.gen(function* () {
			const { alerts, orgId, rule } = yield* openIncidentWith(testDb, ["team"])
			const run = Effect.runPromiseWith(yield* Effect.context())
			duringResolve.push(() => run(Effect.asVoid(alerts.deleteRule(orgId, adminGrants, rule.id))))
			state.tracesAggregateRows = errorRateRows(0.5)
			yield* ticks(alerts, 40)

			// The retry reuses the key, so it carries the bytes of the attempt that may have landed.
			const [first, retry] = attempts
			assert.isDefined(first)
			assert.isDefined(retry)
			assert.isTrue(retry.landed)
			assert.strictEqual(retry.key, first.key)
			assert.strictEqual(retry.body, first.body)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: fetchImpl })))
	})

	it.effect("links the all-clear to the alerts list, not to what was deleted", () => {
		const testDb = createTestDb(trackedDbs)
		const sent: Array<Sent> = []
		return Effect.gen(function* () {
			const { alerts, orgId, rule } = yield* openIncidentWith(testDb, ["team"])
			yield* alerts.deleteRule(orgId, adminGrants, rule.id)
			yield* tick(alerts)

			const resolve = Arr.findFirst(sent, (request) => request.event === "resolve")
			const links: { readonly linkUrl?: string; readonly chatUrl?: string } = JSON.parse(
				Option.match(resolve, { onNone: () => "{}", onSome: (request) => request.body }),
			)
			assert.match(links.linkUrl ?? "", /\/alerts$/)
			assert.strictEqual(links.chatUrl, links.linkUrl)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: errorRateRows(10) }), {
					fetch: capturingFetch(sent, { resolves: false }),
				}),
			),
		)
	})
})

describe("AlertsService pages that outlive their incident", () => {
	const fixedTime = 1_710_000_400_000
	const incidentId = "00000000-0000-4000-8000-000000000501"

	/** A PagerDuty rule with one seeded incident (or none) and one queued retry of its page. */
	const run = (incident: {
		readonly status: "open" | "resolved" | "missing"
		readonly acknowledged: boolean
		/** The pager was already told of the ack, for an earlier page. */
		readonly acknowledgeAlreadySent?: boolean
		/** Queuing the late ack fails on every retry of the tick that sends the page. */
		readonly failLateAckOnce?: boolean
		/** Someone acknowledges after the pager accepted the page, before its success is written. */
		readonly acknowledgeWhileSending?: boolean
	}) => {
		const testDb = createTestDb(trackedDbs)
		const actions: Array<string> = []
		/** The PagerDuty alert each request addressed, in the order `actions` holds them. */
		const dedupKeys: Array<string> = []
		const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			const body: { readonly event_action?: string; readonly dedup_key?: string } = JSON.parse(
				requestBodyText(init?.body),
			)
			actions.push(body.event_action ?? "unknown")
			dedupKeys.push(body.dedup_key ?? "")
			if (incident.acknowledgeWhileSending === true && body.event_action === "trigger") {
				await executeSql(
					testDb,
					"update alert_incidents set acknowledged_at = to_timestamp($2 / 1000.0), acknowledged_by_name = 'sam' where id = $1",
					[incidentId, fixedTime + 1_000],
				)
			}
			return new Response("{}", { status: 202 })
		}) as typeof fetch
		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_stale_page")
			const userId = asUserId("user_stale_page")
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
			yield* Effect.promise(() =>
				incident.status === "missing"
					? Promise.resolve()
					: executeSql(
							testDb,
							`INSERT INTO alert_incidents
					   (id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
					    comparator, threshold, first_triggered_at, last_triggered_at, resolved_at, dedupe_key,
					    acknowledged_at, acknowledged_by_name, acknowledged_via, created_at, updated_at)
					 VALUES ($1, $2, $3, 'k', 'Checkout error rate', '__total__', 'error_rate', 'warning', $4,
					    'gt', 5, $5, $5, $6, 'dedupe-stale', $7, $8, $9, $5, $5)`,
							[
								incidentId,
								orgId,
								rule.id,
								incident.status,
								DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime - 120_000)),
								incident.status === "resolved"
									? DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime - 30_000))
									: null,
								incident.acknowledged
									? DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime - 20_000))
									: null,
								incident.acknowledged ? "sam" : null,
								incident.acknowledged ? "web" : null,
							],
						),
			)
			yield* Effect.promise(() =>
				insertDeliveryEventRow(testDb, {
					id: "00000000-0000-4000-8000-000000000502",
					orgId,
					incidentId,
					ruleId: rule.id,
					destinationId: destination.id,
					deliveryKey: "page-1",
					eventType: "trigger",
					attemptNumber: 2,
					status: "queued",
					scheduledAt: fixedTime - 500,
					payloadJson: JSON.stringify({
						eventType: "trigger",
						incidentId,
						dedupeKey: "dedupe-stale",
						rule: { id: rule.id, name: "Checkout error rate", severity: "warning" },
					}),
				}),
			)
			if (incident.acknowledgeAlreadySent === true) {
				yield* Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: "00000000-0000-4000-8000-000000000503",
						orgId,
						incidentId,
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey: "ack-earlier",
						eventType: "acknowledge",
						attemptNumber: 1,
						status: "success",
						scheduledAt: fixedTime - 10_000,
						payloadJson: JSON.stringify({ eventType: "acknowledge", incidentId }),
					}),
				)
			}
			// Creating the destination pinged the pager; only what follows is under test.
			actions.length = 0
			dedupKeys.length = 0
			if (incident.failLateAckOnce === true) yield* refuseDeliveryInserts(testDb, "acknowledge")
			yield* alerts.runSchedulerTick()
			yield* restoreDeliveryInserts(testDb)
			yield* ticks(alerts, 2)
			const acknowledgements = yield* countDeliveries(testDb, "acknowledge")
			const page = yield* Effect.promise(() =>
				queryFirstRow<{ status: string; error: string | null }>(
					testDb,
					`select status, error_message as error from alert_delivery_events where delivery_key = 'page-1'`,
					[],
				),
			)
			return { actions, dedupKeys, page, acknowledgements }
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
					fetch: fetchImpl,
				}),
			),
		)
	}

	it.effect("does not send a retried page once its incident has resolved", () =>
		Effect.gen(function* () {
			const { actions, page } = yield* run({ status: "resolved", acknowledged: false })
			assert.deepStrictEqual(actions, [])
			assert.strictEqual(page?.status, "failed")
			assert.strictEqual(page?.error, "Not sent: the incident resolved before this page went out")
		}),
	)

	it.effect("does not send a retried page whose incident went with its rule", () =>
		Effect.gen(function* () {
			const { actions, page } = yield* run({ status: "missing", acknowledged: false })
			assert.deepStrictEqual(actions, [])
			assert.strictEqual(page?.status, "failed")
		}),
	)

	it.effect("still sends a retried page while the incident is open", () =>
		Effect.gen(function* () {
			const { actions, page } = yield* run({ status: "open", acknowledged: false })
			assert.deepStrictEqual(actions, ["trigger"])
			assert.strictEqual(page?.status, "success")
		}),
	)

	it.effect("tells the pager about an acknowledgement that came before its page landed", () =>
		Effect.gen(function* () {
			const { actions, dedupKeys } = yield* run({ status: "open", acknowledged: true })
			assert.deepStrictEqual(actions, ["trigger", "acknowledge"])
			// The acknowledgement is for the alert the page just opened, not some other one.
			assert.isAbove(dedupKeys[0]?.length ?? 0, 0)
			assert.strictEqual(dedupKeys[1], dedupKeys[0])
		}),
	)

	it.effect("acknowledges the late page even when an earlier page was already acknowledged", () =>
		Effect.gen(function* () {
			const { actions, dedupKeys } = yield* run({
				status: "open",
				acknowledged: true,
				acknowledgeAlreadySent: true,
			})
			assert.deepStrictEqual(actions, ["trigger", "acknowledge"])
			assert.strictEqual(dedupKeys[1], dedupKeys[0])
		}),
	)

	it.effect("acknowledges a late page on a later tick when queuing its ack failed", () =>
		Effect.gen(function* () {
			const { actions, dedupKeys, acknowledgements } = yield* run({
				status: "open",
				acknowledged: true,
				failLateAckOnce: true,
			})
			assert.deepStrictEqual(actions, ["trigger", "acknowledge"])
			assert.strictEqual(dedupKeys[1], dedupKeys[0])
			assert.strictEqual(acknowledgements, 1)
		}),
	)

	it.effect("acknowledges a page acked between the pager accepting it and its success write", () =>
		Effect.gen(function* () {
			const { actions, acknowledgements } = yield* run({
				status: "open",
				acknowledged: false,
				acknowledgeWhileSending: true,
				failLateAckOnce: true,
			})
			assert.deepStrictEqual(actions, ["trigger", "acknowledge"])
			assert.strictEqual(acknowledgements, 1)
		}),
	)
})

describe("AlertsService pages that land after their incident changed", () => {
	const fixedTime = 1_710_000_400_000
	const incidentId = "00000000-0000-4000-8000-000000000601"
	const newerIncidentId = "00000000-0000-4000-8000-000000000604"

	/**
	 * A PagerDuty incident with one queued page. `resolveWhileSending` resolves the incident while
	 * the page is at the pager, after its stale check passed, as a tick that won the race would.
	 */
	const run = (setup: {
		readonly eventType: "trigger" | "renotify"
		readonly lastDeliveredEventType: string | null
		readonly lastNotifiedAt: number | null
		readonly resolveWhileSending: boolean
		/** An all-clear for this destination is already waiting in the outbox. */
		readonly resolveQueued?: boolean
		readonly destination?: "pagerduty" | "webhook"
		/** Another worker takes the page's claim while it is at the provider. */
		readonly loseClaimWhileSending?: boolean
		/** A newer open incident under the same key has already paged this destination. */
		readonly newerPageLanded?: boolean
		/** The newer incident's page is claimed by another worker and still on its way out. */
		readonly newerPageInFlight?: boolean
		/** Writing the page's own success row fails after the provider accepted it. */
		readonly failPageFinalize?: boolean
		/** Recording the delivery on the resolved incident fails. */
		readonly failIncidentBookkeeping?: boolean
		/** Queuing the late all-clear fails on every retry of the tick that sends the page. */
		readonly failLateResolveOnce?: boolean
		/** An all-clear made after the page landed has already failed for good. */
		readonly resolveFailedAfterLanding?: boolean
		/** Resolution clock relative to the sending claim, including rollback before landing. */
		readonly resolutionOffsetMs?: number
		/** A rollback puts the incident start after the page lands. */
		readonly opensAfterClaimMs?: number
	}) => {
		const testDb = createTestDb(trackedDbs)
		const actions: Array<string> = []
		const dedupKeys: Array<string> = []
		const bodies: Array<Record<string, unknown>> = []
		const isWebhook = setup.destination === "webhook"
		const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			const body: Record<string, unknown> & {
				readonly event_action?: string
				readonly dedup_key?: string
			} = JSON.parse(requestBodyText(init?.body))
			const action = isWebhook
				? (new Headers(init?.headers).get("x-maple-event-type") ?? "unknown")
				: (body.event_action ?? "unknown")
			actions.push(action)
			dedupKeys.push(body.dedup_key ?? "")
			bodies.push(body)
			const isPage = action === "trigger" || action === "renotify"
			if (setup.resolveWhileSending && isPage) {
				await executeSql(
					testDb,
					"update alert_incidents set status = 'resolved', resolved_at = greatest(first_triggered_at, $2), updated_at = $2 where id = $1",
					[
						incidentId,
						DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime + (setup.resolutionOffsetMs ?? 0))),
					],
				)
			}
			// Only one incident per group can be open: the newer one opens once this one resolved.
			if (setup.newerPageLanded === true && isPage) {
				await executeSql(testDb, "update alert_incidents set status = 'open' where id = $1", [
					newerIncidentId,
				])
			}
			if (setup.loseClaimWhileSending === true && isPage) {
				await executeSql(
					testDb,
					"update alert_delivery_events set claimed_by = 'another-worker' where delivery_key = 'late-page'",
					[],
				)
			}
			return new Response("{}", { status: 202 })
		}) as typeof fetch
		return Effect.gen(function* () {
			yield* TestClock.setTime(fixedTime)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_late_page")
			const userId = asUserId("user_late_page")
			const destination = isWebhook
				? yield* webhook(alerts, orgId, userId, "team")
				: yield* alerts.createDestination(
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
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO alert_incidents
				   (id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
				    comparator, threshold, first_triggered_at, last_triggered_at, dedupe_key,
				    last_delivered_event_type, last_notified_at, created_at, updated_at)
				 VALUES ($1, $2, $3, 'k', 'Checkout error rate', '__total__', 'error_rate', 'warning', 'open',
				    'gt', 5, $4, $4, 'dedupe-late', $5, $6, $4, $4)`,
					[
						incidentId,
						orgId,
						rule.id,
						DateTime.toDateUtc(
							DateTime.makeUnsafe(fixedTime + (setup.opensAfterClaimMs ?? -120_000)),
						),
						setup.lastDeliveredEventType,
						setup.lastNotifiedAt === null
							? null
							: DateTime.toDateUtc(DateTime.makeUnsafe(setup.lastNotifiedAt)),
					],
				),
			)
			yield* Effect.promise(() =>
				insertDeliveryEventRow(testDb, {
					id: "00000000-0000-4000-8000-000000000602",
					orgId,
					incidentId,
					ruleId: rule.id,
					destinationId: destination.id,
					deliveryKey: "late-page",
					eventType: setup.eventType,
					attemptNumber: 1,
					status: "queued",
					scheduledAt: fixedTime - 500,
					payloadJson: JSON.stringify({
						eventType: setup.eventType,
						incidentId,
						dedupeKey: "dedupe-late",
						rule: { id: rule.id, name: "Checkout error rate", severity: "warning" },
					}),
				}),
			)
			if (setup.newerPageLanded === true) {
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO alert_incidents
					   (id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
					    comparator, threshold, first_triggered_at, last_triggered_at, dedupe_key,
					    last_delivered_event_type, last_notified_at, created_at, updated_at)
					 VALUES ($1, $2, $3, 'k2', 'Checkout error rate', '__total__', 'error_rate', 'critical', 'resolved',
					    'gt', 5, $4, $4, 'dedupe-late', 'trigger', $4, $4, $4)`,
						[
							newerIncidentId,
							orgId,
							rule.id,
							DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime - 1_000)),
						],
					),
				)
				yield* Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: "00000000-0000-4000-8000-000000000605",
						orgId,
						incidentId: newerIncidentId,
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey: "newer-page",
						eventType: "trigger",
						attemptNumber: 1,
						status: "success",
						scheduledAt: fixedTime - 1_000,
						payloadJson: JSON.stringify({ eventType: "trigger", incidentId: newerIncidentId }),
					}),
				)
				if (setup.newerPageInFlight === true) {
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							`update alert_delivery_events
							 set status = 'processing', claimed_by = 'another-worker', claimed_at = $1, claim_expires_at = $2
							 where delivery_key = 'newer-page'`,
							[
								DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime - 1_000)),
								DateTime.toDateUtc(DateTime.makeUnsafe(fixedTime + 3_600_000)),
							],
						),
					)
				}
			}
			if (setup.failPageFinalize === true) {
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE FUNCTION refuse_page_success() RETURNS trigger AS $$
						 BEGIN
						   IF NEW.delivery_key = 'late-page' AND NEW.status = 'success' THEN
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
						`CREATE TRIGGER refuse_page_success BEFORE UPDATE ON alert_delivery_events
						 FOR EACH ROW EXECUTE FUNCTION refuse_page_success()`,
						[],
					),
				)
			}
			if (setup.failIncidentBookkeeping === true) {
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE FUNCTION refuse_resolved_incident_write() RETURNS trigger AS $$
						 BEGIN
						   IF OLD.status <> 'open' AND NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
						     RAISE EXCEPTION 'incident write refused';
						   END IF;
						   RETURN NEW;
						 END $$ LANGUAGE plpgsql`,
						[],
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE TRIGGER refuse_resolved_incident_write BEFORE UPDATE ON alert_incidents
						 FOR EACH ROW EXECUTE FUNCTION refuse_resolved_incident_write()`,
						[],
					),
				)
			}
			if (setup.resolveFailedAfterLanding === true) {
				yield* Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: "00000000-0000-4000-8000-000000000604",
						orgId,
						incidentId,
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey: "resolve-failed",
						eventType: "resolve",
						attemptNumber: 1,
						status: "failed",
						scheduledAt: fixedTime + 1_000,
						createdAt: fixedTime + 1_000,
						payloadJson: JSON.stringify({ eventType: "resolve", incidentId }),
					}),
				)
			}
			if (setup.resolveQueued === true) {
				yield* Effect.promise(() =>
					insertDeliveryEventRow(testDb, {
						id: "00000000-0000-4000-8000-000000000603",
						orgId,
						incidentId,
						ruleId: rule.id,
						destinationId: destination.id,
						deliveryKey: "resolve-waiting",
						eventType: "resolve",
						attemptNumber: 1,
						status: "queued",
						// Due only after the page, so the page lands first.
						scheduledAt: fixedTime + 30_000,
						payloadJson: JSON.stringify({ eventType: "resolve", incidentId }),
					}),
				)
			}
			// Creating the destination pinged the pager; only what follows is under test.
			actions.length = 0
			dedupKeys.length = 0
			if (setup.failLateResolveOnce === true) yield* refuseDeliveryInserts(testDb, "resolve")
			yield* alerts.runSchedulerTick()
			yield* restoreDeliveryInserts(testDb)
			yield* ticks(alerts, 2)
			const allClears = yield* countDeliveries(testDb, "resolve")
			const incident = yield* Effect.promise(() =>
				queryFirstRow<{ lastDelivered: string | null; lastNotifiedAt: Date | null }>(
					testDb,
					`select last_delivered_event_type as "lastDelivered", last_notified_at as "lastNotifiedAt"
					 from alert_incidents where id = $1`,
					[incidentId],
				),
			)
			const lateResolve = yield* Effect.promise(() =>
				queryFirstRow<{ status: string; providerMessage: string | null }>(
					testDb,
					`select status, provider_message as "providerMessage" from alert_delivery_events
					 where incident_id = $1 and event_type = 'resolve'`,
					[incidentId],
				),
			)
			return {
				actions,
				dedupKeys,
				bodies,
				allClears,
				lateResolve,
				lastDelivered: incident?.lastDelivered ?? null,
				lastNotifiedAt: incident?.lastNotifiedAt?.getTime() ?? null,
			}
		}).pipe(
			Effect.provide(
				makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
					fetch: fetchImpl,
				}),
			),
		)
	}

	it.effect("resolves a reminder that landed after its flap-suppressed incident resolved", () =>
		Effect.gen(function* () {
			// Flap-suppressed: an inherited anchor and nothing delivered, so the resolve itself sent nothing.
			const { actions, dedupKeys, lastDelivered } = yield* run({
				eventType: "renotify",
				lastDeliveredEventType: null,
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
			})
			assert.deepStrictEqual(actions, ["trigger", "resolve"])
			// The all-clear closes the alert the reminder just opened.
			assert.strictEqual(dedupKeys[1], dedupKeys[0])
			assert.strictEqual(lastDelivered, "resolve")
		}),
	)

	it.effect("sends one all-clear when one is already waiting to go out after the page", () =>
		Effect.gen(function* () {
			const { actions } = yield* run({
				eventType: "trigger",
				lastDeliveredEventType: "trigger",
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
				resolveQueued: true,
			})
			assert.deepStrictEqual(actions, ["trigger", "resolve"])
		}),
	)

	it.effect("sends no all-clear for a page delivered while the incident stays open", () =>
		Effect.gen(function* () {
			const { actions, lastDelivered, lastNotifiedAt } = yield* run({
				eventType: "trigger",
				lastDeliveredEventType: null,
				lastNotifiedAt: null,
				resolveWhileSending: false,
			})
			assert.deepStrictEqual(actions, ["trigger"])
			assert.strictEqual(lastDelivered, "trigger")
			assert.strictEqual(lastNotifiedAt, fixedTime)
		}),
	)

	it.effect("resolves a late page whose worker lost its claim before recording it", () =>
		Effect.gen(function* () {
			const { actions } = yield* run({
				eventType: "renotify",
				lastDeliveredEventType: null,
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
				loseClaimWhileSending: true,
			})
			assert.deepStrictEqual(actions, ["trigger", "resolve"])
		}),
	)

	it.effect("resolves a late page when recording it on the incident fails", () =>
		Effect.gen(function* () {
			const { actions } = yield* run({
				eventType: "renotify",
				lastDeliveredEventType: null,
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
				failIncidentBookkeeping: true,
			})
			assert.deepStrictEqual(actions, ["trigger", "resolve"])
		}),
	)

	it.effect("holds a late all-clear back while a newer incident's page holds the same key", () =>
		Effect.gen(function* () {
			const { actions, lateResolve } = yield* run({
				eventType: "renotify",
				lastDeliveredEventType: null,
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
				newerPageLanded: true,
			})
			assert.deepStrictEqual(actions, ["trigger"])
			assert.strictEqual(lateResolve?.status, "skipped")
			assert.include(lateResolve?.providerMessage ?? "", "newer incident")
		}),
	)

	it.effect("holds a late all-clear back while a newer incident's page is still on its way out", () =>
		Effect.gen(function* () {
			const { actions, lateResolve } = yield* run({
				eventType: "renotify",
				lastDeliveredEventType: null,
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
				newerPageLanded: true,
				newerPageInFlight: true,
			})
			assert.deepStrictEqual(actions, ["trigger"])
			assert.strictEqual(lateResolve?.status, "skipped")
			assert.include(lateResolve?.providerMessage ?? "", "newer incident")
		}),
	)

	it.effect("resolves a late page when writing its own delivery row fails", () =>
		Effect.gen(function* () {
			const { actions, dedupKeys } = yield* run({
				eventType: "renotify",
				lastDeliveredEventType: null,
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
				failPageFinalize: true,
			})
			// The retry finds the incident resolved and does not page again.
			assert.deepStrictEqual(actions, ["trigger", "resolve"])
			assert.strictEqual(dedupKeys[1], dedupKeys[0])
		}),
	)

	it.effect("resolves a late page on a later tick when queuing its all-clear failed", () =>
		Effect.gen(function* () {
			const { actions, dedupKeys, allClears } = yield* run({
				eventType: "renotify",
				lastDeliveredEventType: null,
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
				failLateResolveOnce: true,
			})
			assert.deepStrictEqual(actions, ["trigger", "resolve"])
			assert.strictEqual(dedupKeys[1], dedupKeys[0])
			// The tick after the repair finds the all-clear sent and queues no second one.
			assert.strictEqual(allClears, 1)
		}),
	)

	it.effect("resolves a late page whose resolve is stamped before the page's claim", () =>
		Effect.gen(function* () {
			const { actions, allClears } = yield* run({
				eventType: "renotify",
				lastDeliveredEventType: null,
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
				resolutionOffsetMs: -5_000,
				failLateResolveOnce: true,
			})
			assert.deepStrictEqual(actions, ["trigger", "resolve"])
			assert.strictEqual(allClears, 1)
		}),
	)

	for (const { scenario, resolutionOffsetMs, opensAfterClaimMs } of [
		{
			scenario: "the close is clamped to the incident start",
			resolutionOffsetMs: -5_000,
			opensAfterClaimMs: 5_000,
		},
		{
			scenario: "the clock rolls back after the close",
			resolutionOffsetMs: 5_000,
			opensAfterClaimMs: -120_000,
		},
	]) {
		it.effect(`repairs a late page when ${scenario}`, () =>
			Effect.gen(function* () {
				const { actions, allClears } = yield* run({
					eventType: "renotify",
					lastDeliveredEventType: null,
					lastNotifiedAt: null,
					resolveWhileSending: true,
					resolutionOffsetMs,
					opensAfterClaimMs,
					failLateResolveOnce: true,
				})
				assert.deepStrictEqual(actions, ["trigger", "resolve"])
				assert.strictEqual(allClears, 1)
			}),
		)
	}

	it.effect("repairs nothing for a late page answered by an all-clear made after it landed", () =>
		Effect.gen(function* () {
			// The all-clear failed for good, so only the repair's own check keeps a second one out.
			const { actions, allClears } = yield* run({
				eventType: "renotify",
				lastDeliveredEventType: null,
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
				resolveFailedAfterLanding: true,
				failLateResolveOnce: true,
			})
			assert.deepStrictEqual(actions, ["trigger"])
			assert.strictEqual(allClears, 1)
		}),
	)

	it.effect("sends a late webhook all-clear as a lifecycle CloudEvent", () =>
		Effect.gen(function* () {
			const { actions, bodies } = yield* run({
				eventType: "renotify",
				lastDeliveredEventType: null,
				lastNotifiedAt: fixedTime - 60_000,
				resolveWhileSending: true,
				destination: "webhook",
			})
			assert.deepStrictEqual(actions, ["renotify", "resolve"])
			const resolve = bodies[1]
			assert.strictEqual(resolve?.eventType, "resolve")
			assert.strictEqual(resolve?.dedupeKey, "dedupe-late")
			assert.deepInclude(resolve?.event, { type: "dev.maple.alert.lifecycle.resolve.v1" })
		}),
	)

	it.effect("keeps a later notification time when an earlier claim finishes last", () =>
		Effect.gen(function* () {
			const later = fixedTime + 600_000
			const { lastDelivered, lastNotifiedAt } = yield* run({
				eventType: "trigger",
				lastDeliveredEventType: "renotify",
				lastNotifiedAt: later,
				resolveWhileSending: false,
			})
			assert.strictEqual(lastNotifiedAt, later)
			assert.strictEqual(lastDelivered, "renotify")
		}),
	)

	it.effect("records that someone was told even when the anchor is ahead of the claim", () =>
		Effect.gen(function* () {
			const later = fixedTime + 600_000
			const { lastDelivered, lastNotifiedAt } = yield* run({
				eventType: "trigger",
				lastDeliveredEventType: null,
				lastNotifiedAt: later,
				resolveWhileSending: false,
			})
			assert.strictEqual(lastNotifiedAt, later)
			assert.strictEqual(lastDelivered, "trigger")
		}),
	)
})

describe("AlertsService reminders and acknowledgements", () => {
	const TICKS = 36

	/**
	 * A firing incident ticked past its 30-minute reminder. `acknowledgeAtTick` acknowledges it
	 * while that tick's check is running: after the tick read the incident, before it writes.
	 */
	const run = (acknowledgeAtTick: number | null) => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: errorRateRows(10) }
		const requests: Array<string> = []
		const hook = { armed: false, ran: false }
		const acknowledge = Effect.suspend(() => {
			if (!hook.armed || hook.ran) return Effect.void
			hook.ran = true
			return Effect.promise(() =>
				executeSql(
					testDb,
					`update alert_incidents
					    set acknowledged_at = now(), acknowledged_by_name = 'sam', acknowledged_via = 'web'
					  where status = 'open'`,
					[],
				),
			)
		})
		const base = makeWarehouseStub(state)
		const warehouse: WarehouseQueryServiceApi = {
			...base,
			rawSqlQuery: (tenant, sql, options) =>
				Effect.andThen(acknowledge, base.rawSqlQuery(tenant, sql, options)),
			compiledQueryWithCapabilities: (tenant, compile, options) =>
				Effect.andThen(acknowledge, base.compiledQueryWithCapabilities(tenant, compile, options)),
			compiledQueryFirst: (tenant, compiled, options) =>
				Effect.andThen(acknowledge, base.compiledQueryFirst(tenant, compiled, options)),
		}
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_reminder_ack")
			const userId = asUserId("user_reminder_ack")
			const team = yield* webhook(alerts, orgId, userId, "team")
			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				tieredRule([tier("critical", 5, [team.id])], 30),
			)
			// The tick each request count was first seen at, so the reminder's tick can be read back.
			const sentAfterTick = yield* Effect.forEach(Arr.range(1, TICKS), (index) =>
				Effect.gen(function* () {
					hook.armed = index === acknowledgeAtTick
					yield* tick(alerts)
					return requests.length
				}),
			)
			const reminderTick = Arr.findFirstIndex(sentAfterTick, (sent) => sent >= 2)
			const incident = yield* Effect.promise(() =>
				queryFirstRow<{ lastNotifiedAt: Date | null }>(
					testDb,
					`select last_notified_at as "lastNotifiedAt" from alert_incidents where status = 'open'`,
					[],
				),
			)
			return {
				requests,
				hook,
				reminderTick,
				lastNotifiedAt: incident?.lastNotifiedAt?.getTime() ?? null,
			}
		}).pipe(Effect.provide(makeLayer(testDb, warehouse, { fetch: recordingFetch(requests) })))
	}

	it.effect("sends no reminder when the ack lands while the reminder's check is running", () =>
		Effect.gen(function* () {
			const unacknowledged = yield* run(null)
			assert.deepStrictEqual(unacknowledged.requests, ["trigger team", "renotify team"])
			const reminderTick = Option.getOrThrow(unacknowledged.reminderTick) + 1

			const { requests, hook, lastNotifiedAt } = yield* run(reminderTick)
			assert.isTrue(hook.ran)
			assert.deepStrictEqual(requests, ["trigger team"])
			// The reminder clock still reads the page that went out, so an unacknowledge
			// finds the reminder overdue instead of a full interval away.
			assert.isBelow(
				lastNotifiedAt ?? Number.POSITIVE_INFINITY,
				DEFAULT_CLOCK_EPOCH_MS + Duration.toMillis(Duration.minutes(reminderTick)),
			)
		}),
	)

	it.effect(
		"inserts escalation and renotify deliveries atomically under the claim so a DB blip never loses them",
		() => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(10) }
			const requests: Array<string> = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_atomic_escalate")
				const userId = asUserId("user_atomic_escalate")
				const team = yield* webhook(alerts, orgId, userId, "team")
				const pager = yield* webhook(alerts, orgId, userId, "pager")
				yield* alerts.createRule(
					orgId,
					userId,
					adminGrants,
					tieredRule([tier("warning", 5, [team.id]), tier("critical", 20, [pager.id])], 30),
				)

				// Opens at warning and pages #team.
				yield* ticks(alerts, 2)
				assert.deepStrictEqual(requests, ["trigger team"])

				// First critical breach warms the 2-of-2 window; second tick triggers escalation.
				state.tracesAggregateRows = errorRateRows(30)
				yield* tick(alerts)
				assert.notInclude(requests, "trigger pager")

				// Refuse `trigger` delivery inserts right before the escalating tick: the escalation
				// write must roll back completely (incident stays at warning) rather than advancing
				// severity and permanently dropping the critical page.
				yield* refuseDeliveryInserts(testDb, "trigger")
				yield* tick(alerts)
				const afterBlip = yield* Effect.promise(() =>
					queryFirstRow<{ severity: string }>(
						testDb,
						"select severity from alert_incidents where status = 'open'",
						[],
					),
				)
				assert.strictEqual(afterBlip?.severity, "warning")
				assert.notInclude(requests, "trigger pager")

				// Once inserts recover, the next tick escalates cleanly and delivers to the critical tier.
				yield* restoreDeliveryInserts(testDb)
				yield* tick(alerts)
				const afterRecovery = yield* Effect.promise(() =>
					queryFirstRow<{ severity: string; lastNotifiedAt: Date | null }>(
						testDb,
						`select severity, last_notified_at as "lastNotifiedAt" from alert_incidents where status = 'open'`,
						[],
					),
				)
				assert.strictEqual(afterRecovery?.severity, "critical")
				assert.include(requests, "trigger pager")

				// Now refuse `renotify` delivery inserts when the 30m reminder comes due: `lastNotifiedAt`
				// must roll back so the reminder is sent on the next healthy tick instead of lost.
				const anchorBeforeRenotify = afterRecovery?.lastNotifiedAt?.getTime() ?? null
				yield* refuseDeliveryInserts(testDb, "renotify")
				yield* TestClock.adjust(Duration.minutes(31))
				yield* alerts.runSchedulerTick()
				const duringRenotifyBlip = yield* Effect.promise(() =>
					queryFirstRow<{ lastNotifiedAt: Date | null }>(
						testDb,
						`select last_notified_at as "lastNotifiedAt" from alert_incidents where status = 'open'`,
						[],
					),
				)
				assert.strictEqual(
					duringRenotifyBlip?.lastNotifiedAt?.getTime() ?? null,
					anchorBeforeRenotify,
				)
				assert.notInclude(requests, "renotify pager")

				yield* restoreDeliveryInserts(testDb)
				yield* tick(alerts)
				assert.include(requests, "renotify pager")
			}).pipe(
				Effect.provide(
					makeLayer(testDb, makeWarehouseStub(state), { fetch: recordingFetch(requests) }),
				),
			)
		},
	)

	it.effect(
		"clears silencedAt and delivers the critical trigger when a silenced incident escalates alongside a concurrent ack",
		() => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(10) }
			const requests: Array<string> = []
			const hook = { armed: false, ran: false }
			const acknowledge = Effect.suspend(() => {
				if (!hook.armed || hook.ran) return Effect.void
				hook.ran = true
				return Effect.promise(() =>
					executeSql(
						testDb,
						`update alert_incidents
						    set acknowledged_at = now(), acknowledged_by_name = 'sam', acknowledged_via = 'web'
						  where status = 'open'`,
						[],
					),
				)
			})
			const base = makeWarehouseStub(state)
			const warehouse: WarehouseQueryServiceApi = {
				...base,
				rawSqlQuery: (tenant, sql, options) =>
					Effect.andThen(acknowledge, base.rawSqlQuery(tenant, sql, options)),
				compiledQueryWithCapabilities: (tenant, compile, options) =>
					Effect.andThen(acknowledge, base.compiledQueryWithCapabilities(tenant, compile, options)),
				compiledQueryFirst: (tenant, compiled, options) =>
					Effect.andThen(acknowledge, base.compiledQueryFirst(tenant, compiled, options)),
			}
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_silenced_escalate_ack")
				const userId = asUserId("user_silenced_escalate_ack")
				const team = yield* webhook(alerts, orgId, userId, "team")
				const pager = yield* webhook(alerts, orgId, userId, "pager")
				yield* alerts.createRule(
					orgId,
					userId,
					adminGrants,
					tieredRule([tier("warning", 5, [team.id]), tier("critical", 20, [pager.id])], 30),
				)

				// Open at warning, warm 1 critical breach (2-of-2 required to escalate), then mark it
				// as owing a held-back silenced page (as if a silence just ended).
				yield* ticks(alerts, 2)
				state.tracesAggregateRows = errorRateRows(30)
				yield* tick(alerts)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`update alert_incidents
						    set silenced_at = first_triggered_at, last_delivered_event_type = null
						  where status = 'open'`,
						[],
					),
				)
				requests.length = 0

				// Second critical breach triggers escalation while a concurrent ack commits right after
				// the prefetch read.
				hook.armed = true
				yield* tick(alerts)

				assert.isTrue(hook.ran)
				assert.include(requests, "trigger pager")
				const row = yield* Effect.promise(() =>
					queryFirstRow<{ severity: string; silencedAt: Date | null; acknowledgedAt: Date | null }>(
						testDb,
						`select severity, silenced_at as "silencedAt", acknowledged_at as "acknowledgedAt"
						   from alert_incidents where status = 'open'`,
						[],
					),
				)
				assert.strictEqual(row?.severity, "critical")
				assert.isNull(row?.silencedAt)
				assert.isNull(row?.acknowledgedAt)
			}).pipe(Effect.provide(makeLayer(testDb, warehouse, { fetch: recordingFetch(requests) })))
		},
	)
})
