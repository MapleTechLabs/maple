import { afterEach, assert, it } from "@effect/vitest"
import { AlertRuleUpsertRequest, type QueryBuilderQueryDraftPayload } from "@maple/domain/http"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { createQueryDraft } from "@maple/query-engine/query-builder"
import { Array as Arr, Duration, Effect, Layer, Option, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createWebhookDestination,
	DEFAULT_CLOCK_EPOCH_MS,
	makeLayer,
	okFetch,
	tracesRow,
} from "./alerts-service-test-support"
import { stubWarehouseRows } from "./alerts-warehouse-test-support"

const dbs: TestDb[] = []
afterEach(() => cleanupTestDbs(dbs))

const START = "2023-11-14 22:13:20"
const totals = (count: number) => ({
	minutesWithData: count > 0 ? 5 : 0,
	spanCount: count,
	estimatedSpanCount: count,
	errorCount: 0,
	estimatedErrorCount: 0,
	lastSeen: START,
})
/** When a probe's window starts: the first time its SQL names. */
const startOf = (sql: string) =>
	Option.getOrElse(Str.match(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/)(sql), () => [""])[0]

const queryRule = (
	whereClause: string,
	groupBy: ReadonlyArray<string> = [],
	source: Pick<QueryBuilderQueryDraftPayload, "dataSource" | "aggregation"> = {
		dataSource: "traces",
		aggregation: "error_rate",
	},
) => ({
	signalType: "builder_query" as const,
	queryBuilderDraft: {
		...createQueryDraft(0),
		...source,
		whereClause,
		addOns: { ...createQueryDraft(0).addOns, groupBy: groupBy.length > 0 },
		groupBy: [...groupBy],
	},
})
const BUILT_IN = { signalType: "error_rate" as const, groupBy: ["service.name"] }
const SPLIT = queryRule("root_only = true", ["service.name"])
/** Fires on the number of log lines: checkout's 200 are over the threshold, api's 4 are not. */
const LOGS = queryRule("", ["service.name"], { dataSource: "logs", aggregation: "count" })
const FILTERED = queryRule('root_only = true AND service.name = "checkout"')

interface Traffic {
	checkout: "failing" | "silent" | "healthy"
}

/** An error rate rule whose only incident is on `groupName`; other services always send data. */
const withIncident = (signal: typeof BUILT_IN | ReturnType<typeof queryRule>, groupName: string) =>
	Effect.gen(function* () {
		const state: Traffic = { checkout: "failing" }
		const probes: string[] = []
		const rows = stubWarehouseRows((options, _tenant, sql) => {
			const context = options?.context ?? ""
			if (context === "telemetryLiveness") {
				const isQuiet = state.checkout === "silent" && startOf(sql()) > START
				const service = Str.includes("checkout")(sql()) ? "checkout" : "another service"
				probes.push(Str.includes("production")(sql()) ? `${service} in production` : service)
				return Effect.succeed([totals(isQuiet ? 0 : 200)])
			}
			if (context === "telemetryLivenessPulse") {
				probes.push("organisation")
				return Effect.succeed([{ signal: "spans", count: 200, lastSeen: START }])
			}
			const errorRate = state.checkout === "failing" ? 42 : 1
			return Effect.succeed([
				...(groupName === "all" ? [] : [tracesRow({ groupName: "api", count: 4, errorRate: 1 })]),
				...(state.checkout === "silent" ? [] : [tracesRow({ groupName, count: 200, errorRate })]),
			])
		})
		const context = yield* Layer.build(
			makeLayer(createTestDb(dbs), makeWarehouseServiceStub(rows), { fetch: okFetch }),
		)
		const alerts = yield* alertServices.pipe(Effect.provide(context))
		const orgId = asOrgId("org_quiet_service")
		const userId = asUserId("user_quiet_service")
		yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
		const destination = yield* createWebhookDestination(alerts, orgId, userId)
		yield* alerts.createRule(
			orgId,
			userId,
			adminGrants,
			new AlertRuleUpsertRequest({
				name: "Error rate",
				severity: "critical",
				enabled: true,
				comparator: "gt",
				threshold: 5,
				windowMinutes: 5,
				minimumSampleCount: 10,
				consecutiveBreachesRequired: 1,
				consecutiveHealthyRequired: 1,
				destinationIds: [destination.id],
				...signal,
			}),
		)
		const statuses = Effect.map(alerts.listIncidents(orgId), ({ incidents }) =>
			Arr.map(incidents, (incident) => incident.status),
		)
		const checkAfter = (minutes: number) =>
			Effect.andThen(
				TestClock.adjust(Duration.minutes(minutes)),
				Effect.andThen(alerts.runSchedulerTick(), statuses),
			)
		assert.deepStrictEqual(yield* checkAfter(0), ["open"])
		return { state, probes, checkAfter }
	})

it.effect.each([
	["built-in, split by service", BUILT_IN, "checkout", "checkout"],
	["query, split by service", SPLIT, "checkout", "checkout"],
	["query, filtered to the service", FILTERED, "all", "checkout"],
	[
		"query, filtered to the service and split by more",
		queryRule('service.name = "checkout"', ["service.name", "span.name"]),
		"checkout, GET /pay",
		"checkout",
	],
	[
		"query, split by service in one environment",
		queryRule('deployment.environment = "production"', ["service.name"]),
		"checkout",
		"checkout in production",
	],
] as const)("an incident stays open while its service sends nothing: %s", ([, signal, groupName, probed]) =>
	Effect.gen(function* () {
		const { state, probes, checkAfter } = yield* withIncident(signal, groupName)
		state.checkout = "silent"
		assert.deepStrictEqual(yield* checkAfter(10), ["open"])
		assert.deepStrictEqual(yield* checkAfter(1), ["open"])
		assert.deepStrictEqual(Arr.dedupe(probes), [probed])
	}),
)

it.effect.each([
	["no service", queryRule('span.name = "GET /checkout"'), "all"],
	["a service filter that is not exact", queryRule('service.name contains "check"'), "all"],
	["split by more than the service", queryRule("", ["service.name", "span.name"]), "checkout"],
	["logs split by service", LOGS, "checkout"],
	[
		"an environment left out",
		queryRule('deployment.environment != "staging"', ["service.name"]),
		"checkout",
	],
	[
		"an environment filter that is not exact",
		queryRule('service.name = "checkout" AND deployment.environment contains "prod"'),
		"all",
	],
	[
		"an environment read as a resource attribute",
		queryRule('resource.deployment.environment = "production"', ["service.name"]),
		"checkout",
	],
] as const)("a query rule still asks about the whole organisation: %s", ([, signal, groupName]) =>
	Effect.gen(function* () {
		const { state, probes, checkAfter } = yield* withIncident(signal, groupName)
		state.checkout = "silent"
		assert.deepStrictEqual(yield* checkAfter(10), ["resolved"])
		assert.deepStrictEqual(Arr.dedupe(probes), ["organisation"])
	}),
)

it.effect.each([
	["split by service", SPLIT, "checkout"],
	["filtered to the service", FILTERED, "all"],
] as const)("a query rule's held incident closes after 6 hours without data: %s", ([, signal, groupName]) =>
	Effect.gen(function* () {
		const { state, checkAfter } = yield* withIncident(signal, groupName)
		state.checkout = "silent"
		// Held from this check on.
		assert.deepStrictEqual(yield* checkAfter(10), ["open"])
		assert.deepStrictEqual(yield* checkAfter(359), ["open"])
		assert.deepStrictEqual(yield* checkAfter(1), ["resolved"])
	}),
)

it.effect.each([
	["split by service", SPLIT, "checkout"],
	["filtered to the service", FILTERED, "all"],
] as const)("a query rule's held incident closes once healthy data returns: %s", ([, signal, groupName]) =>
	Effect.gen(function* () {
		const { state, checkAfter } = yield* withIncident(signal, groupName)
		state.checkout = "silent"
		assert.deepStrictEqual(yield* checkAfter(10), ["open"])
		state.checkout = "healthy"
		assert.deepStrictEqual(yield* checkAfter(1), ["resolved"])
	}),
)
