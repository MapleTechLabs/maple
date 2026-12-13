import {
	AlertFlowGraph,
	AlertFlowUpsertRequest,
	AlertRuleUpsertRequest,
	type OrgId,
} from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Duration, Effect, Exit, Schema, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import { MAX_ABSENT_GROUPS_PER_CHECK } from "./absent-groups"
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

/** Silent checks after which the state heartbeat has just written the group's row. */
const SILENT_TICKS = 5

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

/** A traces count split by service as the editor sends it: a new draft object on every save. */
const servicesDraft = (whereClause: string) => ({
	id: "q",
	name: "A",
	dataSource: "traces" as const,
	aggregation: "count" as const,
	whereClause,
	groupBy: ["service.name"],
	addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
})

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

/** When the rule last read data for a group and last wrote its state, in epoch milliseconds. */
const stateTimes = (testDb: TestDb, ruleId: string, groupKey: string) =>
	Effect.promise(() =>
		queryFirstRow<{ reported: number | null; evaluated: number | null }>(
			testDb,
			`select round(extract(epoch from last_reported_at) * 1000)::float8 as "reported",
			        round(extract(epoch from last_evaluated_at) * 1000)::float8 as "evaluated"
			   from alert_rule_states where rule_id = $1 and group_key = $2`,
			[ruleId, groupKey],
		),
	).pipe(Effect.map((row) => row ?? { reported: null, evaluated: null }))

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

	it.effect("stops expecting a group once its incident is resolved by hand", () => {
		const testDb = createTestDb(trackedDbs)
		const both = [healthy("checkout"), healthy("payments")]
		const state = { tracesAggregateRows: both }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_resolved")
			const rule = yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 2)
			const [payments] = (yield* alerts.listIncidents(orgId)).incidents
			if (payments === undefined) return yield* Effect.die("expected a payments incident")

			// Payments was decommissioned: resolving its incident drops it from the rule's memory.
			yield* alerts.resolveIncident(orgId, payments.id, dana)
			yield* ticks(alerts, 3)
			assert.deepStrictEqual(
				Arr.map(yield* incidentsOf(alerts, orgId), ([group, status]) => [group, status]),
				[["payments", "resolved"]],
			)
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout"])

			// Back again, it is a group like any other, and going silent fires once more.
			state.tracesAggregateRows = both
			yield* tick(alerts)
			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 2)
			assert.sameDeepMembers(
				Arr.map(yield* incidentsOf(alerts, orgId), ([group, status]) => [group, status]),
				[
					["payments", "resolved"],
					["payments", "open"],
				],
			)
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

	it.effect("keeps the incident of a silent group that is past the cap", () => {
		const testDb = createTestDb(trackedDbs)
		// Two more silent groups than one check takes.
		const services = Arr.map(
			Arr.range(1, MAX_ABSENT_GROUPS_PER_CHECK + 2),
			(n) => `svc-${Str.padStart(3, "0")(String(n))}`,
		)
		const state = { tracesAggregateRows: [healthy("alive"), ...Arr.map(services, healthy)] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_cap")
			yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			state.tracesAggregateRows = [healthy("alive")]
			const statuses = Effect.map(alerts.listIncidents(orgId), (list) =>
				Arr.map(list.incidents, (row) => row.status),
			)

			// The first fifty fire. The two left over are checked next, ahead of those already firing.
			yield* ticks(alerts, 2)
			assert.deepStrictEqual(yield* statuses, Arr.replicate("open", MAX_ABSENT_GROUPS_PER_CHECK))
			yield* ticks(alerts, 3)
			// Each tick now leaves two firing groups unchecked. They never reach the orphaned-incident
			// pass, which would probe their telemetry and hold or close an incident that is still right.
			assert.deepStrictEqual(yield* statuses, Arr.replicate("open", services.length))
			const untouched = yield* Effect.promise(() =>
				queryFirstRow<{ held: number; probed: number }>(
					testDb,
					`select (select count(*)::int from alert_incidents where hold_reason is not null) as "held",
					        (select count(*)::int from alert_rule_states where last_error is not null) as "probed"`,
					[],
				),
			)
			// The stub warehouse cannot answer a telemetry probe: one would leave an error on the rule.
			assert.deepStrictEqual(untouched, { held: 0, probed: 0 })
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

	// The grouping lives only in the draft, and every save sends the draft again.
	it.effect("keeps a query builder rule's groups until its draft asks for other data", () => {
		const testDb = createTestDb(trackedDbs)
		const state = { tracesAggregateRows: [healthy("checkout"), healthy("payments")] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_draft_edit")
			const rule = yield* createGroupedRule(alerts, orgId, true, {
				signalType: "builder_query",
				queryBuilderDraft: servicesDraft('attr.http.route = "/orders"'),
				threshold: 1000,
			})

			yield* alerts.runSchedulerTick()
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout", "payments"])
			// The same draft saved again, with another name, compiles to the same query.
			yield* rule.edit({ name: "Requests by service" })
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), ["checkout", "payments"])

			yield* rule.edit({ queryBuilderDraft: servicesDraft('attr.http.route = "/carts"') })
			assert.deepStrictEqual(yield* rememberedGroups(testDb, rule.id), [])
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

	it.effect("an empty window does not move the time a group last reported", () => {
		const testDb = createTestDb(trackedDbs)
		const both = [healthy("checkout"), healthy("payments")]
		const state = { tracesAggregateRows: both }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_last_reported")
			const rule = yield* createGroupedRule(alerts, orgId, true)

			yield* alerts.runSchedulerTick()
			const seen = yield* stateTimes(testDb, rule.id, "payments")
			assert.strictEqual(seen.reported, DEFAULT_CLOCK_EPOCH_MS)

			// Eight checks without payments. Its row is written as it starts to breach, as its
			// incident opens, and again with the state heartbeat at seven minutes.
			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, 8)
			const silent = yield* stateTimes(testDb, rule.id, "payments")
			assert.strictEqual(silent.reported, DEFAULT_CLOCK_EPOCH_MS)
			assert.strictEqual(silent.evaluated, DEFAULT_CLOCK_EPOCH_MS + 7 * 60_000)
			// Checkout kept reporting, so its time moved with the row's heartbeat.
			const reporting = yield* stateTimes(testDb, rule.id, "checkout")
			assert.strictEqual(reporting.reported, DEFAULT_CLOCK_EPOCH_MS + 6 * 60_000)

			state.tracesAggregateRows = both
			yield* tick(alerts)
			const back = yield* stateTimes(testDb, rule.id, "payments")
			assert.strictEqual(back.reported, DEFAULT_CLOCK_EPOCH_MS + 9 * 60_000)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("records a report that lands between two state heartbeats of a firing group", () => {
		const testDb = createTestDb(trackedDbs)
		const breaching = [healthy("checkout"), failing("payments")]
		const state = { tracesAggregateRows: breaching }
		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_absent_group_stamp_edge")
			const rule = yield* createGroupedRule(alerts, orgId, true)

			// Firing on its value, then silent: an empty window breaches too, so its state reads the same.
			yield* alerts.runSchedulerTick()
			yield* tick(alerts)
			state.tracesAggregateRows = [healthy("checkout")]
			yield* ticks(alerts, SILENT_TICKS)
			const silent = yield* stateTimes(testDb, rule.id, "payments")
			// The heartbeat just wrote the row, so the next check is one the gate would skip.
			assert.strictEqual(silent.evaluated, DEFAULT_CLOCK_EPOCH_MS + (1 + SILENT_TICKS) * 60_000)
			assert.isBelow(silent.reported ?? 0, silent.evaluated ?? 0)

			state.tracesAggregateRows = breaching
			yield* tick(alerts)
			const back = yield* stateTimes(testDb, rule.id, "payments")
			assert.strictEqual(back.reported, DEFAULT_CLOCK_EPOCH_MS + (2 + SILENT_TICKS) * 60_000)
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
