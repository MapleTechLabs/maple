import { createHash } from "node:crypto"
import type { IncidentPushEvent } from "@maple/backend-notifications/push/MobilePushService"
import {
	AlertFlowGraph,
	AlertFlowUpsertRequest,
	AlertRuleUpsertRequest,
	type OrgId,
} from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Duration, Effect, Exit, Schema } from "effect"
import { TestClock } from "effect/testing"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"

import { AlertFlowRunner } from "./AlertFlowRunner"
import { AlertFlowsService } from "./AlertFlowsService"
import type { AlertIncidentActor } from "./AlertIncidentAckService"
import {
	type AlertServices,
	DEFAULT_CLOCK_EPOCH_MS,
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createWebhookDestination,
	makeLayer,
	makeWarehouseStub,
	okFetch,
	tracesRow,
} from "./alerts-service-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const healthy = (groupName: string) =>
	tracesRow({ groupName, count: 200, errorRate: 0.5, estimatedSpanCount: 200 })

const failing = (groupName: string) =>
	tracesRow({ groupName, count: 200, errorRate: 42, estimatedSpanCount: 200 })

const tick = (alerts: AlertServices) =>
	Effect.gen(function* () {
		yield* TestClock.adjust(Duration.minutes(1))
		yield* alerts.runSchedulerTick()
	})

const ticks = (alerts: AlertServices, count: number) =>
	Effect.forEach(Arr.range(1, count), () => tick(alerts), { discard: true })

/** Checks an hour apart: a day of silence in a few ticks. */
const hourlyTicks = (alerts: AlertServices, hours: number) =>
	Effect.forEach(
		Arr.range(1, hours),
		() => Effect.andThen(TestClock.adjust(Duration.hours(1)), alerts.runSchedulerTick()),
		{ discard: true },
	)

const dana: AlertIncidentActor = { userId: asUserId("user_dana"), name: "Dana Kim", source: "web" }

type RuleFields = Partial<ConstructorParameters<typeof AlertRuleUpsertRequest>[0]>

type Measures = RuleFields & { readonly signalType: NonNullable<RuleFields["signalType"]> }

/** What a rule measures and how it splits: an error rate by service unless a test says otherwise. */
const ERROR_RATE_BY_SERVICE: Measures = { groupBy: ["service.name"], signalType: "error_rate" }

/** A rule grouped by service that alerts on no data, firing after two checks in a row. */
const createGroupedRule = (
	alerts: AlertServices,
	orgId: OrgId,
	alertOnNoData: boolean,
	measures: Measures = ERROR_RATE_BY_SERVICE,
) =>
	Effect.gen(function* () {
		const userId = asUserId(`user_${orgId}`)
		const destination = yield* createWebhookDestination(alerts, orgId, userId)
		const request = (fields: RuleFields) =>
			new AlertRuleUpsertRequest({
				name: "Error rate by service",
				severity: "critical",
				enabled: true,
				comparator: "gt",
				threshold: 5,
				windowMinutes: 5,
				minimumSampleCount: 10,
				consecutiveBreachesRequired: 2,
				consecutiveHealthyRequired: 1,
				alertOnNoData,
				destinationIds: [destination.id],
				...measures,
				...fields,
			})
		const rule = yield* alerts.createRule(orgId, userId, adminGrants, request({}))
		return {
			id: rule.id,
			destinationId: destination.id,
			edit: (fields: RuleFields) =>
				alerts.updateRule(orgId, userId, adminGrants, rule.id, request(fields)),
		}
	})

const incidentsOf = (alerts: AlertServices, orgId: OrgId) =>
	Effect.map(alerts.listIncidents(orgId), (list) =>
		Arr.map(list.incidents, (row) => [row.groupKey, row.status, row.lastObservedValue] as const),
	)

const rememberedGroups = (testDb: TestDb, ruleId: string) =>
	Effect.promise(() =>
		queryFirstRow<{ groups: ReadonlyArray<string> }>(
			testDb,
			`select coalesce(array_agg(group_key order by group_key), '{}') as "groups"
			   from alert_rule_states where rule_id = $1`,
			[ruleId],
		),
	).pipe(Effect.map((row) => row?.groups ?? []))

/** Incidents held on a telemetry check, and rule errors: a probe the stub warehouse cannot answer leaves one. */
const telemetryChecks = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ held: number; probed: number }>(
			testDb,
			`select (select count(*)::int from alert_incidents where hold_reason is not null) as "held",
			        (select count(*)::int from alert_rule_states where last_error is not null) as "probed"`,
			[],
		),
	)

const decodeGraph = Schema.decodeUnknownSync(AlertFlowGraph)

const REFUSE_STATE_DELETE_FUNCTION = `create function refuse_state_delete() returns trigger
	language plpgsql as $$ begin raise exception 'state rows cannot be deleted'; end $$`
const REFUSE_STATE_DELETE_TRIGGER = `create trigger refuse_state_delete before delete on alert_rule_states
	for each statement execute function refuse_state_delete()`

// Postgres refuses an index row over 2,704 bytes, and one refused key fails the whole rule's check.
describe("a grouped rule whose group value is longer than Postgres can index", () => {
	it.effect("fires and resolves each long group on its own", () => {
		const testDb = createTestDb(trackedDbs)
		// Hex digests do not compress, so the index row is as long as the value.
		const stack = Arr.join(
			Arr.makeBy(80, (line) => createHash("sha256").update(`${line}`).digest("hex")),
			" ",
		)
		const [first, second] = [`${stack} first`, `${stack} second`]
		const state = { tracesAggregateRows: [failing(first), failing(second), failing("short")] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_long_group")
			const rule = yield* createGroupedRule(alerts, orgId, false)
			yield* ticks(alerts, 2)

			const groups = yield* rememberedGroups(testDb, rule.id)
			assert.lengthOf(groups, 3)
			assert.include(groups, "short")
			assert.isTrue(Arr.every(groups, (group) => group.length <= 512))
			assert.deepStrictEqual(
				Arr.map(yield* incidentsOf(alerts, orgId), ([, status]) => status),
				["open", "open", "open"],
			)

			state.tracesAggregateRows = [healthy(first), failing(second), failing("short")]
			yield* ticks(alerts, 1)
			assert.lengthOf(
				Arr.filter(yield* incidentsOf(alerts, orgId), ([, status]) => status === "resolved"),
				1,
			)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})
})

describe("a grouped rule that alerts on no data", () => {
	it.effect("fires for a group that stops reporting, and resolves when it reports again", () => {
		const testDb = createTestDb(trackedDbs)
		const both = [healthy("checkout"), healthy("payments")]
		const state = { tracesAggregateRows: both }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group")
			yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [])

			// Payments goes silent. One check without it is not enough to fire.
			state.tracesAggregateRows = [healthy("checkout")]
			yield* tick(alerts)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [])
			yield* tick(alerts)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [["payments", "open", null]])

			// Still silent: the incident stays open, and checkout was never touched.
			yield* tick(alerts)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [["payments", "open", null]])

			state.tracesAggregateRows = both
			yield* tick(alerts)
			assert.deepStrictEqual(
				Arr.map(yield* incidentsOf(alerts, orgId), ([group, status]) => [group, status]),
				[["payments", "resolved"]],
			)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("stays quiet for a group that stops reporting when the switch is off", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [healthy("checkout"), healthy("payments")] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_off")
			yield* createGroupedRule(alerts, orgId, false)

			yield* alerts.runSchedulerTick()
			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 3)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("opens nothing for a query that never matched a group", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [] as ReadonlyArray<Record<string, unknown>> }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_never")
			const rule = yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			yield* ticks(alerts, 3)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [])
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), [])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("tests as no data, not as a breach, when the query matches no group", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [] as ReadonlyArray<Record<string, unknown>> }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_test")
			const userId = asUserId("user_absent_group_test")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const result = yield* alerts.testRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "Error rate by service",
					severity: "critical",
					groupBy: ["service.name"],
					signalType: "error_rate",
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					alertOnNoData: true,
					destinationIds: [destination.id],
				}),
			)
			assert.strictEqual(result.status, "skipped")
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("fires for every known group when the whole result goes empty", () => {
		const testDb = createTestDb(trackedDbs)
		const state = {
			tracesAggregateRows: [healthy("checkout"), healthy("payments")] as ReadonlyArray<
				Record<string, unknown>
			>,
		}
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_all")
			yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			state.tracesAggregateRows = []
			yield* ticks(alerts, 2)
			assert.sameDeepMembers(yield* incidentsOf(alerts, orgId), [
				["checkout", "open", null],
				["payments", "open", null],
			])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect(
		"still fires for a group that goes silent after its threshold incident was resolved by hand",
		() => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: [healthy("checkout"), failing("payments")] }
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const alerts = yield* alertServices
				const orgId = asOrgId("org_absent_group_threshold")
				yield* createGroupedRule(alerts, orgId, true)

				yield* alerts.runSchedulerTick()
				yield* tick(alerts)
				const [breaching] = (yield* alerts.listIncidents(orgId)).incidents
				if (breaching === undefined) return yield* Effect.die("expected a payments incident")
				assert.strictEqual(breaching.lastObservedValue, 42)
				yield* alerts.resolveIncident(orgId, breaching.id, dana)

				// The resolve was about the error rate. Payments going silent afterwards is news.
				state.tracesAggregateRows = [healthy("checkout")]
				yield* ticks(alerts, 4)
				assert.sameDeepMembers(yield* incidentsOf(alerts, orgId), [
					["payments", "resolved", 42],
					["payments", "open", null],
				])
			}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
		},
	)

	// Each edit leaves payments behind. A rule that still expected it would fire two checks later.
	it.effect.each([
		["the switch is turned on after a group already left", "switch", false, { alertOnNoData: true }],
		["the split changes", "split", true, { groupBy: ["attr.http.route"] }],
		["the environments change", "environments", true, { environments: ["production"] }],
	] as const)("forgets every group when %s", ([, slug, startsOn, edit]) => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [healthy("checkout"), healthy("payments")] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId(`org_absent_edit_${slug}`)
			const rule = yield* createGroupedRule(alerts, orgId, startsOn)

			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout", "payments"])
			yield* rule.edit({ alertOnNoData: true, ...edit })
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), [])

			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 3)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [])
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout"])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("forgets every group on the retry of an edit whose first attempt could not forget them", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [healthy("checkout"), healthy("payments")] }
		const storedEnvironments = Effect.promise(() =>
			queryFirstRow<{ environments: ReadonlyArray<string> | null }>(
				testDb,
				`select environments_json as "environments" from alert_rules where org_id = $1`,
				["org_absent_edit_retry"],
			),
		).pipe(Effect.map((row) => row?.environments ?? null))
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_edit_retry")
			const rule = yield* createGroupedRule(alerts, orgId, true)
			yield* alerts.runSchedulerTick()

			// The database refuses the delete that forgets the groups.
			yield* Effect.promise(() => executeSql(testDb, REFUSE_STATE_DELETE_FUNCTION))
			yield* Effect.promise(() => executeSql(testDb, REFUSE_STATE_DELETE_TRIGGER))
			const refused = yield* Effect.exit(rule.edit({ environments: ["production"] }))
			assert.isTrue(Exit.isFailure(refused))
			// The edit did not land without it, so the same request is still a change.
			assert.isNull(yield* storedEnvironments)
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout", "payments"])

			yield* Effect.promise(() =>
				executeSql(testDb, "drop trigger refuse_state_delete on alert_rule_states"),
			)
			yield* rule.edit({ environments: ["production"] })
			assert.deepStrictEqual(yield* storedEnvironments, ["production"])
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), [])

			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 3)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("forgets every group when the rule is switched off and on", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [healthy("checkout"), healthy("payments")] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_toggled")
			const rule = yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			yield* rule.edit({ enabled: false })
			// Payments is retired while the rule is off.
			state.tracesAggregateRows = [healthy("checkout")]
			yield* TestClock.adjust(Duration.hours(1))
			yield* rule.edit({ enabled: true })
			yield* ticks(alerts, 3)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("keeps its groups and a silent group's incident through a window edit", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [healthy("checkout"), healthy("payments")] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_window_edit")
			const rule = yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [["payments", "open", null]])

			// The window sets the query's bucket width and changes no group.
			yield* rule.edit({ windowMinutes: 10 })
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout", "payments"])
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [["payments", "open", null]])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("keeps its groups through an edit that leaves the query alone", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [healthy("checkout"), healthy("payments")] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_threshold_edit")
			const rule = yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			yield* rule.edit({ threshold: 10, name: "Error rate by service, looser" })
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout", "payments"])

			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [["payments", "open", null]])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("closes the incident of a group that sent no data for 24 hours, and forgets the group", () => {
		const testDb = createTestDb(trackedDbs)
		const both = [healthy("checkout"), healthy("payments")]
		const state = { tracesAggregateRows: both }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_expired")
			const rule = yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [["payments", "open", null]])

			// Checked every hour and still silent: 23 hours and 2 minutes after its last data.
			yield* hourlyTicks(alerts, 23)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [["payments", "open", null]])

			yield* hourlyTicks(alerts, 1)
			assert.deepStrictEqual(
				Arr.map(yield* incidentsOf(alerts, orgId), ([group, status]) => [group, status]),
				[["payments", "resolved"]],
			)
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout"])
			// Closed on the rule's own memory: no telemetry check ran, and nothing was held.
			assert.deepStrictEqual(yield* telemetryChecks(testDb), { held: 0, probed: 0 })
			// The all-clear says why, where "back within its threshold" would be untrue.
			const allClear = yield* Effect.promise(() =>
				queryFirstRow<{ payload: string }>(
					testDb,
					`select payload_json::text as "payload" from alert_delivery_events where event_type = 'resolve'`,
					[],
				),
			)
			assert.include(allClear?.payload ?? "", "this group sent no data for 24 hours")

			// The rule no longer expects it, so more silence opens nothing.
			yield* ticks(alerts, 3)
			assert.deepStrictEqual(
				Arr.map(yield* incidentsOf(alerts, orgId), ([group, status]) => [group, status]),
				[["payments", "resolved"]],
			)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("keeps the incident of a silent group whose last report was never recorded", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [healthy("checkout"), healthy("payments")] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_unrecorded")
			const rule = yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 2)
			// A row written before the column existed: its checks say nothing about its data.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"update alert_rule_states set last_reported_at = null where rule_id = $1",
					[rule.id],
				),
			)

			yield* hourlyTicks(alerts, 26)
			assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [["payments", "open", null]])
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout", "payments"])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("ends the flow episode of a group that sent no data for 24 hours", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [healthy("checkout"), healthy("payments")] }
		const episodes = Effect.promise(() =>
			queryFirstRow<{ groups: ReadonlyArray<string> }>(
				testDb,
				`select coalesce(array_agg(group_key order by group_key), '{}') as "groups"
				   from alert_rule_states where signal_since is not null`,
				[],
			),
		).pipe(Effect.map((row) => row?.groups ?? []))
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const runner = yield* AlertFlowRunner
			const orgId = asOrgId("org_absent_group_flow")
			const rule = yield* createGroupedRule(alerts, orgId, true)
			yield* flows.create(
				orgId,
				asUserId(`user_${orgId}`),
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Silent services",
					graph: decodeGraph({
						nodes: [
							{ id: "silent", kind: "signal", rule_id: rule.id },
							{
								id: "tell",
								kind: "notify",
								destination_ids: [rule.destinationId],
								severity: "critical",
							},
						],
						edges: [{ from: "silent", to: "tell" }],
					}),
				}),
			)

			yield* alerts.runSchedulerTick()
			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(yield* episodes, ["payments"])
			// The flow run tells its destination, which opens the run's incident.
			yield* runner.runTick

			yield* hourlyTicks(alerts, 23)
			assert.deepStrictEqual(yield* episodes, ["payments"])

			// The episode ends on the rule's own memory, and the group is forgotten with it.
			yield* hourlyTicks(alerts, 1)
			assert.deepStrictEqual(yield* episodes, [])
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout"])
			assert.deepStrictEqual(yield* telemetryChecks(testDb), { held: 0, probed: 0 })

			// The flow's all-clear says why: nothing came back within a threshold.
			yield* runner.runTick
			const allClears = yield* Effect.promise(() =>
				queryFirstRow<{ payloads: string }>(
					testDb,
					`select coalesce(string_agg(payload_json::text, ' '), '') as "payloads"
					   from alert_delivery_events where event_type = 'resolve'`,
					[],
				),
			)
			assert.include(allClears?.payloads ?? "", "this group sent no data for 24 hours")
			assert.notInclude(allClears?.payloads ?? "", "back within its threshold")

			// Back on the very next check with one breach: a new group, which needs two.
			state.tracesAggregateRows = [healthy("checkout"), failing("payments")]
			yield* tick(alerts)
			assert.deepStrictEqual(yield* episodes, [])
			yield* tick(alerts)
			assert.deepStrictEqual(yield* episodes, ["payments"])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})
})

it.effect("only retires incidents and state that predate the rule edit", () => {
	const testDb = createTestDb(trackedDbs)
	const state = { tracesAggregateRows: [failing("payments")] }
	return Effect.gen(function* () {
		yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
		const alerts = yield* alertServices
		const orgId = asOrgId("org_edit_fresh_tick")
		const rule = yield* createGroupedRule(alerts, orgId, true)
		yield* alerts.runSchedulerTick()
		yield* tick(alerts)
		assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [["payments", "open", 42]])

		// PGlite has one connection. A deferred trigger puts the next tick's writes
		// at the commit boundary, after the edit SQL and before any follow-up read.
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`
			create function next_tick() returns trigger language plpgsql as $$
			begin
				insert into alert_rule_states (org_id, rule_id, group_key, consecutive_breaches, updated_at)
				values (new.org_id, new.id, 'first-breach', 1, now());
				insert into alert_incidents
					(id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
					 comparator, threshold, first_triggered_at, last_triggered_at, last_observed_value,
					 dedupe_key, created_at, updated_at)
				values ('00000000-0000-4000-8000-000000000022', new.org_id, new.id, 'new-incident',
					new.name, 'new-group', 'error_rate', 'critical', 'open', 'gt', 5,
					now(), now(), 17, 'new-group', now(), now());
				return new;
			end $$`,
			),
		)
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`
			create constraint trigger after_rule_edit after update on alert_rules
			deferrable initially deferred for each row execute function next_tick()`,
			),
		)
		yield* rule.edit({ environments: ["production"] })
		assert.sameDeepMembers(yield* incidentsOf(alerts, orgId), [
			["payments", "resolved", 42],
			["new-group", "open", 17],
		])
		assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["first-breach"])
	}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
})

it.effect("rolls back a grouped edit if the all-clear outbox cannot accept every retirement", () => {
	const testDb = createTestDb(trackedDbs)
	const state = { tracesAggregateRows: [failing("payments"), failing("checkout")] }
	return Effect.gen(function* () {
		yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
		const alerts = yield* alertServices
		const orgId = asOrgId("org_edit_outbox")
		const rule = yield* createGroupedRule(alerts, orgId, true)
		yield* alerts.runSchedulerTick()
		yield* tick(alerts)
		const before = yield* incidentsOf(alerts, orgId)
		assert.sameDeepMembers(before, [
			["payments", "open", 42],
			["checkout", "open", 42],
		])
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`
			alter table alert_delivery_events add constraint block_all_clears check (event_type <> 'resolve')`,
			),
		)
		const edit = rule.edit({ environments: ["production"] })
		assert.isTrue(Exit.isFailure(yield* Effect.exit(edit)))
		assert.sameDeepMembers(yield* incidentsOf(alerts, orgId), before)
		assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout", "payments"])
		yield* Effect.promise(() =>
			executeSql(testDb, "alter table alert_delivery_events drop constraint block_all_clears"),
		)
		yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
		yield* edit
		yield* edit
		const invalidTimes = yield* Effect.promise(() =>
			queryFirstRow<{ count: number }>(
				testDb,
				"select count(*)::int as count from alert_incidents where resolved_at is null or resolved_at < first_triggered_at",
				[],
			),
		)
		assert.strictEqual(invalidTimes?.count, 0)
		const queued = yield* Effect.promise(() =>
			queryFirstRow<{ count: number; due: number }>(
				testDb,
				`select count(*)::int as count, count(*) filter (where scheduled_at <= to_timestamp($1))::int as due
from alert_delivery_events where event_type = 'resolve'`,
				[DEFAULT_CLOCK_EPOCH_MS / 1000],
			),
		)
		assert.deepStrictEqual(queued, { count: 2, due: 2 })
	}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
})

it.effect("bounds the resolution time of each group independently on a clock rollback", () => {
	const testDb = createTestDb(trackedDbs)
	const state = { tracesAggregateRows: [failing("payments")] }
	return Effect.gen(function* () {
		yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
		const alerts = yield* alertServices
		const orgId = asOrgId("org_independent_clocks")
		const rule = yield* createGroupedRule(alerts, orgId, true)
		yield* alerts.runSchedulerTick()
		yield* tick(alerts)
		state.tracesAggregateRows = [failing("payments"), failing("checkout")]
		yield* ticks(alerts, 2)
		yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS + 120000)
		yield* rule.edit({ environments: ["production"] })
		const rows = yield* Effect.promise(() =>
			testDb.pglite.query<{ group_key: string; elapsed: number }>(
				"select group_key, extract(epoch from resolved_at - first_triggered_at)::int as elapsed from alert_incidents where rule_id = $1 order by group_key",
				[rule.id],
			),
		)
		assert.deepStrictEqual(rows.rows, [
			{ group_key: "checkout", elapsed: 0 },
			{ group_key: "payments", elapsed: 60 },
		])
	}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
})

it.effect("announces committed retirements even if the updated rule cannot be decoded", () => {
	const testDb = createTestDb(trackedDbs)
	const state = { tracesAggregateRows: [failing("payments")] }
	const pushes: Array<IncidentPushEvent> = []
	return Effect.gen(function* () {
		yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
		const alerts = yield* alertServices
		const orgId = asOrgId("org_announce_before_read")
		const rule = yield* createGroupedRule(alerts, orgId, true)
		yield* alerts.runSchedulerTick()
		yield* tick(alerts)
		// Cause only the returned document to fail decoding, after the update commits.
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`
create function invalid_readback() returns trigger language plpgsql as $$
begin
 new.destination_ids_json := '{"bad":"shape"}'::jsonb;
 return new;
end $$`,
			),
		)
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`create trigger invalid_after_write before update on alert_rules for each row execute function invalid_readback()`,
			),
		)
		const error = yield* Effect.flip(rule.edit({ environments: ["production"] }))
		assert.strictEqual(error._tag, "@maple/http/errors/AlertRuleStoredConfigInvalidError")
		assert.deepStrictEqual(yield* incidentsOf(alerts, orgId), [["payments", "resolved", 42]])
		assert.deepStrictEqual(
			Arr.map(pushes, (p) => p.eventType),
			["trigger", "resolve"],
		)
	}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch, pushes })))
})

it.effect("returns the rule version belonging to the edit even if another write wins the readback", () => {
	const testDb = createTestDb(trackedDbs)
	return Effect.gen(function* () {
		yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
		const alerts = yield* alertServices
		const orgId = asOrgId("org_edit_snapshot")
		const rule = yield* createGroupedRule(alerts, orgId, true)
		// Deterministically replace the name between RETURNING and the next read.
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`
			create function replace_name() returns trigger language plpgsql as $$
			begin
				update alert_rules set name = 'Later edit' where id = new.id;
				return new;
			end $$`,
			),
		)
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`
			create constraint trigger replace_after_edit after update on alert_rules
			deferrable initially deferred for each row when (new.name = 'First edit')
			execute function replace_name()`,
			),
		)
		const edited = yield* rule.edit({ name: "First edit" })
		assert.strictEqual((yield* alerts.listRules(orgId)).rules[0]?.name, "Later edit")
		assert.strictEqual(edited.name, "First edit")
	}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub({}), { fetch: okFetch })))
})
