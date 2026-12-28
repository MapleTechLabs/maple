import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Context, Effect, Layer, Option, Result, Schema } from "effect"
import { TestClock } from "effect/testing"
import {
	AlertRuleDocument,
	AlertRulePreviewResponse,
	DashboardDocument,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import { MIGRATION_CODE_TTL_MS } from "@maple/domain/migration/model"
import { DISABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import * as Policy from "@maple/domain/policy"
import { UptimeMonitorConfig } from "@maple/domain/uptime"
import { UptimeIntervalSeconds, UptimeMonitorId } from "@maple/primitives"
import { QueryEngineExecuteResponse } from "@maple/domain/query-engine"
import { CompareMigrationItemOutput, FinishMigrationCheckOutput } from "@maple/mcp-outputs"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { AlertsService } from "@maple/backend-alerting/AlertsService"
import { SlosService } from "@maple/backend-alerting/slos/SlosService"
import { UptimeMonitorsService } from "@maple/backend-alerting/uptime/UptimeMonitorsService"
import { MigrationService } from "@maple/backend-core/migration/MigrationService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { PromqlBadQueryError, PromqlQueryService } from "@maple/backend-core/promql/PromqlQueryService"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { executeSql, testEdgeCache, useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { testEnv } from "@maple/backend-vcs/__tests__/harness"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"

const freshDb = useFreshTestDb()

const orgId = Schema.decodeSync(OrgId)("org_migration_compare")
const userId = Schema.decodeSync(UserId)("user_migration_compare")
const NOW = Date.UTC(2026, 11, 20, 12)
const DAY = 86_400_000
const FROM = "2026-12-19 12:00:00"
const TO = "2026-12-20 12:00:00"
const DASHBOARD = "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"
const RULE = "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7a1"
const SLO = "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7b1"
const MONITOR = "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7c1"
const CREATED_AT = "2026-12-10T10:00:00.000Z"

const query = (id: string, aggregation: string, groupBy?: string) => ({
	id,
	name: id,
	dataSource: "traces",
	aggregation,
	whereClause: "",
	groupBy: groupBy === undefined ? [] : [groupBy],
	addOns: { groupBy: groupBy !== undefined, having: false, orderBy: false, limit: false, legend: false },
})
const LAYOUT = { x: 0, y: 0, w: 4, h: 4 }
const stat = { reduceToValue: { field: "all", aggregate: "avg" } }

const board = Schema.decodeUnknownSync(DashboardDocument)({
	id: DASHBOARD,
	name: "Checkout overview",
	timeRange: { type: "relative", value: "12h" },
	createdAt: CREATED_AT,
	updatedAt: CREATED_AT,
	widgets: [
		{
			id: "w-p95",
			visualization: "stat",
			display: { title: "Checkout p95 latency", unit: "duration_ms" },
			layout: LAYOUT,
			dataSource: {
				kind: "query",
				resultShape: "timeseries",
				queries: [query("q1", "p95_duration")],
				transform: stat,
			},
		},
		{
			id: "w-requests",
			visualization: "chart",
			display: { title: "Requests" },
			layout: LAYOUT,
			dataSource: { kind: "query", resultShape: "timeseries", queries: [query("q2", "count")] },
		},
		{
			id: "w-routes",
			visualization: "table",
			display: { title: "Slowest routes" },
			layout: LAYOUT,
			dataSource: {
				kind: "query",
				resultShape: "breakdown",
				queries: [query("q3", "avg_duration", "service.name")],
				// The table shows two of the three routes.
				transform: { limit: 2 },
			},
		},
		{
			id: "w-note",
			visualization: "markdown",
			display: { title: "About", markdown: { content: "Owned by the shop team" } },
			layout: LAYOUT,
			dataSource: { kind: "route", endpoint: "markdown_static", params: {} },
		},
	],
})

const rule = Schema.decodeSync(AlertRuleDocument)({
	id: RULE,
	name: "Checkout errors",
	notes: null,
	notificationTemplate: null,
	enabled: false,
	severity: "critical",
	serviceNames: ["checkout"],
	excludeServiceNames: [],
	environments: [],
	tags: [],
	groupBy: null,
	signalType: "error_rate",
	comparator: "gt",
	threshold: 0.05,
	thresholdUpper: null,
	windowMinutes: 5,
	minimumSampleCount: 0,
	consecutiveBreachesRequired: 1,
	breachesOutOf: null,
	evaluationIntervalMinutes: null,
	thresholds: [{ severity: "critical", value: 0.05, upper: null, recoveryValue: null, destinationIds: [] }],
	consecutiveHealthyRequired: 1,
	renotifyIntervalMinutes: 60,
	apdexThresholdMs: null,
	queryBuilderDraft: null,
	rawQuerySql: null,
	rawQueryReducer: null,
	destinationIds: [],
	noDataBehavior: "skip",
	lastEvaluationError: null,
	lastEvaluationErrorKind: null,
	slowedIntervalMinutes: null,
	slowedAt: null,
	lastEvaluatedAt: null,
	lastScheduledAt: null,
	createdAt: CREATED_AT,
	updatedAt: CREATED_AT,
	createdBy: userId,
	updatedBy: userId,
})

const point = (bucket: string, value: number, provisional = false) => ({
	bucket,
	value,
	sampleCount: 100,
	status: "healthy",
	provisional,
})
/** Two incidents: the first turned critical while it was open. */
const preview = {
	bucketSeconds: 300,
	windowMinutes: 5,
	threshold: 0.05,
	thresholdUpper: null,
	thresholds: rule.thresholds,
	comparator: "gt",
	series: [
		{
			groupKey: "all",
			points: [
				point("2026-12-20T11:50:00.000Z", 0.04),
				point("2026-12-20T11:55:00.000Z", 0.02),
				point("2026-12-20T12:00:00.000Z", 0.9, true),
			],
		},
	],
	wouldFire: [
		{
			groupKey: "all",
			start: "2026-12-19T13:00:00.000Z",
			end: "2026-12-19T13:10:00.000Z",
			severity: "warning",
		},
		{
			groupKey: "all",
			start: "2026-12-19T13:10:00.000Z",
			end: "2026-12-19T13:20:00.000Z",
			severity: "critical",
		},
		{
			groupKey: "all",
			start: "2026-12-20T02:00:00.000Z",
			end: "2026-12-20T02:20:00.000Z",
			severity: "critical",
		},
		// Healthy for one window, then another incident.
		{
			groupKey: "all",
			start: "2026-12-20T02:20:00.000Z",
			end: "2026-12-20T02:30:00.000Z",
			severity: "critical",
		},
	],
}

interface Maple {
	/** What the query engine answers per aggregation. */
	readonly p95?: number
	readonly truncatedToStart?: string
	readonly permissions?: Policy.Grants
	readonly scopes?: ReadonlyArray<string>
	/** The requests of a single hour. */
	readonly requestsInHour?: number
	readonly rule?: AlertRuleDocument
	readonly board?: DashboardDocument
	/** The traces of the days before the live data are imported. */
	readonly hasHistory?: boolean
}

const answerOf = (maple: Maple, metric: string, isHour: boolean) => {
	switch (metric) {
		case "count":
			if (isHour) {
				return {
					kind: "timeseries",
					source: "traces",
					data: [
						{ bucket: "2026-12-20T11:00:00.000Z", series: { all: maple.requestsInHour ?? 40 } },
					],
				}
			}
			return {
				kind: "timeseries",
				source: "traces",
				data: [
					{ bucket: "2026-12-19T12:00:00.000Z", series: { all: 600 } },
					{ bucket: "2026-12-20T00:00:00.000Z", series: { all: 400 } },
				],
			}
		case "p95_duration":
			return {
				kind: "timeseries",
				source: "traces",
				data: [{ bucket: "2026-12-19T12:00:00.000Z", series: { all: maple.p95 ?? 388 } }],
			}
		default:
			return {
				kind: "breakdown",
				source: "traces",
				data: [
					{ name: "/pay", value: 90 },
					{ name: "/cart", value: 20 },
					{ name: "/health", value: 1 },
				],
			}
	}
}

const layer = (db: TestDb, maple: Maple) =>
	Layer.mergeAll(
		MigrationService.layer,
		OrganizationFeatureFlagsService.fixed({ ...DISABLED_ORGANIZATION_FEATURE_FLAGS, migrations: true }),
		Layer.succeed(CurrentMcpTenant, {
			orgId,
			userId,
			roles: [Schema.decodeSync(RoleName)("org:engineer")],
			permissions: maple.permissions ?? Policy.grantsOf(["org:engineer"]),
			authMode: "self_hosted",
			...(maple.scopes && { scopes: maple.scopes }),
		}),
		Layer.mock(DashboardPersistenceService)({
			get: () => Effect.succeed({ document: maple.board ?? board, version: 1 }),
		}),
		Layer.mock(PromqlQueryService)({
			widget: (_, { query }) =>
				query.includes('service="checkout"')
					? Effect.succeed({
							rows: [{ bucket: "a", up: 7 }],
							resultType: "matrix",
							seriesCount: 1,
							stepSeconds: 60,
							warnings: [],
						})
					: Effect.fail(new PromqlBadQueryError({ message: `unexpected ${query}` })),
		}),
		// These widgets go through the query engine.
		Layer.mock(WarehouseQueryService)({
			asExecutor: () => ({
				orgId,
				query: () => Effect.die("unused"),
				compiledQuery: () => Effect.die("unused"),
				compiledQueryFirst: () => Effect.die("unused"),
			}),
		}),
		Layer.mock(QueryEngineService)({
			execute: (_, request) =>
				Effect.succeed(
					Schema.decodeUnknownSync(QueryEngineExecuteResponse)({
						result: answerOf(
							maple,
							"metric" in request.query ? request.query.metric : "",
							request.startTime === "2026-12-20 11:00:00",
						),
					}),
				),
		}),
		Layer.mock(AlertRulesService)({ listRules: () => Effect.succeed({ rules: [maple.rule ?? rule] }) }),
		Layer.mock(AlertsService)({
			previewRule: () =>
				Effect.succeed(
					Schema.decodeUnknownSync(AlertRulePreviewResponse)({
						...preview,
						truncatedToStart: maple.truncatedToStart ?? null,
					}),
				),
		}),
		Layer.mock(SlosService)({
			attainment: () => Effect.succeed(0.998),
		}),
		Layer.mock(UptimeMonitorsService)({ get: () => Effect.succeed(monitor) }),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				db.layer,
				testEdgeCache(db),
				testEnv({ MAPLE_APP_BASE_URL: "https://app.maple.test" }),
			),
		),
	)

const monitor = {
	id: Schema.decodeSync(UptimeMonitorId)(MONITOR),
	orgId,
	name: "Shop",
	kind: "http" as const,
	config: Schema.decodeSync(UptimeMonitorConfig)({
		_tag: "http",
		url: "https://shop.example.com/health?key=not-for-the-report",
		method: "GET",
		headers: {},
		assertions: [],
		timeoutMs: 10_000,
	}),
	intervalSeconds: Schema.decodeSync(UptimeIntervalSeconds)(60),
	failuresToDown: 2,
	serviceName: null,
	enabled: true,
	destinationIds: [],
	alertRuleId: null,
	heartbeatUrl: null,
	state: {
		status: "up" as const,
		consecutiveFailures: 0,
		consecutiveSuccesses: 1,
		statusChangedAt: null,
		lastCheck: null,
		recent: [],
		lastPingAt: null,
	},
	createdAt: NOW,
	updatedAt: NOW,
}

// The registry's requirements name every tool's services; these tools reach only the ones above.
const attempt = (name: string, params: unknown) => {
	const run = executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(Effect.result)
	return Effect.provide(run, Context.makeUnsafe<Effect.Services<typeof run>>(new Map()))
}
const call = (name: string, params: unknown) =>
	Effect.gen(function* () {
		const result = yield* attempt(name, params)
		if (Result.isFailure(result)) return yield* Effect.die(result.failure)
		const { content, structuredContent } = result.success
		return {
			text: Arr.join(
				Arr.map(content, (part) => part.text),
				"\n",
			),
			output: structuredContent,
		}
	})
const refusal = (name: string, params: unknown) =>
	attempt(name, params).pipe(
		Effect.map((result) => (Result.isFailure(result) ? result.failure.message : undefined)),
	)

const ITEMS = [
	["dashboard", "42", "Checkout overview", DASHBOARD],
	["alert", "7", "Checkout errors", RULE],
	["slo", "9", "Checkout availability", SLO],
	["monitor", "3", "Shop", MONITOR],
] as const
type Kind = (typeof ITEMS)[number][0]

const paramsOf = (kind: Kind, expected: ReadonlyArray<unknown>, over: Record<string, unknown> = {}) => ({
	tool: "sentry",
	kind,
	source_id: Arr.findFirst(ITEMS, (item) => item[0] === kind).pipe(Option.getOrThrow)[1],
	from: FROM,
	to: TO,
	expected,
	...over,
})
const compare = (kind: Kind, expected: ReadonlyArray<unknown>, over: Record<string, unknown> = {}) =>
	call("compare_migration_item", paramsOf(kind, expected, over)).pipe(
		Effect.map(({ text, output }) => ({
			text,
			...Schema.decodeUnknownSync(CompareMigrationItemOutput)(output),
		})),
	)

const sql = (db: TestDb, text: string, params: unknown[] = []) =>
	Effect.promise(() => executeSql(db, text, params))

const NOT_SENT = "Not compared: the old tool's number was not sent"

const WIDGETS = [
	{ name: "Checkout p95 latency", value: 412 },
	{ name: "requests", value: 1010 },
	{ name: "w-routes", value: 2 },
]

const insertRule = (db: TestDb) =>
	sql(
		db,
		`insert into alert_rules (id, org_id, name, enabled, severity, signal_type, comparator, threshold, thresholds_json,
			window_minutes, destination_ids_json, reducer, no_data_behavior, created_at, updated_at, created_by, updated_by)
		values ($1, $2, 'Checkout errors', false, 'critical', 'error_rate', 'gt', 1, '[]'::jsonb, 5, '[]'::jsonb,
			'identity', 'skip', now(), now(), $3, $3)`,
		[RULE, orgId, userId],
	)

/** A migration whose services send since two days, with one item of every kind made in Maple. */
const withItems = <A, E>(
	run: (db: TestDb) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layer>>>,
	maple: Maple = {},
	liveSince = NOW - 2 * DAY,
) =>
	Effect.gen(function* () {
		const db = freshDb()
		yield* TestClock.setTime(NOW)
		return yield* Effect.gen(function* () {
			const migrations = yield* MigrationService
			yield* migrations.start(
				{ orgId, userId },
				{ codeHash: "hash", expiresAt: NOW + MIGRATION_CODE_TTL_MS },
			)
			yield* migrations.reportTools(orgId, {
				tools: [{ tool: "sentry", name: "Sentry", state: "read", signals: [] }],
				finished: true,
			})
			yield* sql(
				db,
				"update migrations set scope = 'both', import_approved_at = now(), import_state = 'done', connected_at = now()",
			)
			yield* migrations.reportServices(orgId, [{ service: "checkout", tools: ["sentry"] }])
			yield* sql(db, "update migration_services set live_since = $1::jsonb", [
				JSON.stringify({ traces: liveSince, logs: null, metrics: null }),
			])
			if (maple.hasHistory) {
				yield* sql(db, "update migration_tools set signals = $1::jsonb", [
					JSON.stringify([
						{ signal: "traces", days: 7, records: 100, bytes: 1000, unavailable: null },
					]),
				])
				yield* sql(
					db,
					`insert into migration_days (org_id, migration_id, tool, signal, day, parts, updated_at)
					select org_id, id, 'sentry', 'traces', to_char(day, 'YYYY-MM-DD'), 1, now()
					from migrations, generate_series('2026-12-10'::date, '2026-12-20'::date, '1 day') as day`,
				)
			}
			for (const [kind, sourceId, name, mapleId] of ITEMS) {
				yield* sql(
					db,
					`insert into migration_items (id, org_id, migration_id, tool, kind, source_id, name, state, maple_id,
						check_state, created_at, updated_at)
					select gen_random_uuid()::text, org_id, id, 'sentry', $1, $2, $3, 'created', $4, 'unchecked', now(), now()
					from migrations`,
					[kind, sourceId, name, mapleId],
				)
			}
			return yield* run(db)
		}).pipe(Effect.provide(layer(db, maple)))
	})

describe("compare_migration_item", () => {
	it.effect("shows each widget next to the original and says where to look", () =>
		withItems(() =>
			Effect.gen(function* () {
				const { text, parts, item, nextStep } = yield* compare("dashboard", WIDGETS)
				expect(text).toMatchSnapshot("a dashboard with one widget that differs")
				expect(Arr.map(parts, (part) => part.matches)).toEqual([false, true, true])
				expect(item).toMatchObject({ state: "differs", summary: "1 of 3 widgets differs" })
				expect(nextStep?.code).toBe("checking")
			}),
		),
	)

	it.effect("runs PromQL widgets with the dashboard's variables", () => {
		const promql = (id: string, query: string) => ({
			id,
			visualization: "chart",
			display: { title: id },
			layout: LAYOUT,
			dataSource: { kind: "promql", query, displayType: "line" },
		})
		return withItems(
			() =>
				Effect.gen(function* () {
					const { parts } = yield* compare("dashboard", [
						{ name: "Up", value: 7 },
						{ name: "Broken", value: 7 },
					])
					expect(parts).toMatchObject([
						{ actual: 7, matches: true },
						{ actual: null, matches: false, note: "Failed in Maple: unexpected down" },
					])
				}),
			{
				board: Schema.decodeUnknownSync(DashboardDocument)({
					id: DASHBOARD,
					name: "Checkout overview",
					timeRange: { type: "relative", value: "12h" },
					createdAt: CREATED_AT,
					updatedAt: CREATED_AT,
					variables: [{ name: "service", type: "textbox", defaultValue: "checkout" }],
					widgets: [promql("Up", 'up{service="$service"}'), promql("Broken", "down")],
				}),
			},
		)
	})

	it.effect("matches once the widget is repaired", () =>
		withItems(
			() =>
				Effect.gen(function* () {
					const { item, likelyCauses } = yield* compare("dashboard", WIDGETS)
					expect(item).toMatchObject({ state: "matches", summary: "All 3 widgets match" })
					expect(likelyCauses).toEqual([])
				}),
			{ p95: 409 },
		),
	)

	it.effect("a widget the agent left out does not match, and an unknown one is refused", () =>
		withItems(() =>
			Effect.gen(function* () {
				const { parts } = yield* compare("dashboard", Arr.take(WIDGETS, 2))
				expect(Arr.map(parts, (part) => part.matches)).toEqual([false, true, false])
				expect(parts[2]).toMatchObject({ actual: 2, note: NOT_SENT })
				// A table only has to run when the agent says so.
				const ran = yield* compare("dashboard", [
					...Arr.take(WIDGETS, 2),
					{ name: "w-routes", value: null },
				])
				expect(ran.parts[2]).toMatchObject({ matches: true, note: "Ran without error. Rows" })
				const partial = yield* compare("dashboard", Arr.drop(WIDGETS, 1))
				// What was sent comes first, so it is compared even on a dashboard with too many widgets.
				expect(Arr.map(partial.parts, (part) => part.matches)).toEqual([true, true, false])
				expect(partial.parts[2]).toMatchObject({
					expected: null,
					matches: false,
					note: NOT_SENT,
				})
				expect(
					yield* refusal(
						"compare_migration_item",
						paramsOf("dashboard", [{ name: "Apdex", value: 1 }]),
					),
				).toContain('has no widget "Apdex". It has "Checkout p95 latency" (w-p95)')
			}),
		),
	)

	it.effect("an accepted item stays accepted while its numbers are the same", () => {
		const maple = { p95: 388 }
		return withItems(
			(db) =>
				Effect.gen(function* () {
					yield* compare("dashboard", WIDGETS)
					yield* sql(
						db,
						"update migration_items set check_state = 'accepted' where kind = 'dashboard'",
					)
					expect((yield* compare("dashboard", WIDGETS)).item.state).toBe("accepted")
					maple.p95 = 350
					expect((yield* compare("dashboard", WIDGETS)).item.state).toBe("differs")
				}),
			maple,
		)
	})

	it.effect("replays an alert and counts how often it would have fired", () =>
		withItems(() =>
			Effect.gen(function* () {
				const same = yield* compare("alert", [
					{ name: "fired", value: 3 },
					{ name: "last_value", value: 0.02 },
				])
				expect(same.parts).toMatchObject([
					{ name: "fired", actual: 3, matches: true },
					{ name: "last_value", actual: 0.02, matches: true },
				])
				const other = yield* compare("alert", [{ name: "fired", value: 6 }])
				expect(other.item.summary).toBe("Times fired: 6 in the old tool, 3 in Maple")
			}),
		),
	)

	it.effect("does not guess for the part of the period an alert can't be replayed over", () =>
		withItems(
			() =>
				Effect.gen(function* () {
					expect(
						yield* refusal(
							"compare_migration_item",
							paramsOf("alert", [{ name: "fired", value: 3 }]),
						),
					).toContain("only from 2026-12-20T00:00:00.000Z")
				}),
			{ truncatedToStart: "2026-12-20T00:00:00.000Z" },
		),
	)

	it.effect("compares an SLO by its attainment, to a tenth of a point", () =>
		withItems(() =>
			Effect.gen(function* () {
				expect((yield* compare("slo", [{ name: "attainment", value: 99.85 }])).item.state).toBe(
					"matches",
				)
				expect((yield* compare("slo", [{ name: "attainment", value: 99.5 }])).item.state).toBe(
					"differs",
				)
			}),
		),
	)

	it.effect("compares how often a monitor checks and says what", () =>
		withItems(() =>
			Effect.gen(function* () {
				const { parts, text } = yield* compare("monitor", [{ name: "interval_seconds", value: 300 }])
				expect(parts).toMatchObject([
					{
						expected: 300,
						actual: 60,
						matches: false,
						note: "Checks https://shop.example.com/health",
					},
				])
				expect(text).not.toContain("not-for-the-report")
			}),
		),
	)

	it.effect("needs the scope of an SLO or monitor to read its numbers", () =>
		withItems(
			() =>
				Effect.gen(function* () {
					expect(
						yield* refusal(
							"compare_migration_item",
							paramsOf("slo", [{ name: "attainment", value: 99.8 }]),
						),
					).toContain("needs the `slos:read` scope")
					expect(
						yield* refusal(
							"compare_migration_item",
							paramsOf("monitor", [{ name: "interval_seconds", value: 60 }]),
						),
					).toContain("needs the `uptime_monitors:read` scope")
				}),
			{ scopes: ["migrations:write"] },
		),
	)

	it.effect("refuses before a day of live data, a period ahead and an item that is not in Maple", () =>
		withItems(
			() =>
				Effect.gen(function* () {
					const params = paramsOf("dashboard", WIDGETS)
					expect(yield* refusal("compare_migration_item", params)).toMatch(/2026-12-21/)
					expect(
						yield* refusal("compare_migration_item", { ...params, to: "2026-12-20 13:00:00" }),
					).toContain("in the future")
					expect(yield* refusal("compare_migration_item", { ...params, to: FROM })).toContain(
						"has to be after",
					)
				}),
			{},
			NOW - DAY / 2,
		),
	)

	const LAST_HOUR = [
		{ name: "Checkout p95 latency", value: 390 },
		{ name: "Requests", value: 42 },
		{ name: "w-routes", value: 2 },
	]

	it.effect("compares the imported history right away, and the last live hour on its own", () => {
		const maple = { p95: 409, hasHistory: true, requestsInHour: 40 }
		return withItems(
			() =>
				Effect.gen(function* () {
					expect(
						yield* refusal("compare_migration_item", paramsOf("dashboard", WIDGETS)),
					).toContain("Send what the old tool shows for that hour alone as expected_last_hour")
					const same = yield* compare("dashboard", WIDGETS, { expected_last_hour: LAST_HOUR })
					expect(same.item.summary).toBe("All 3 widgets match")
					maple.requestsInHour = 20
					const broken = yield* compare("dashboard", WIDGETS, { expected_last_hour: LAST_HOUR })
					expect(broken.item.summary).toBe("1 of 3 widgets differs")
					expect(broken.parts[1]).toMatchObject({
						expected: 1010,
						actual: 1000,
						matches: false,
						note: "In the last hour, which is live data: 42 in the old tool, 20 in Maple",
					})
					const partial = yield* compare("dashboard", WIDGETS, {
						expected_last_hour: Arr.take(LAST_HOUR, 2),
					})
					expect(partial.parts[2]?.note).toContain("number of the last hour was not sent")
					// The live data began at 10:00, so nothing older than the history is shared.
					expect(
						yield* refusal("compare_migration_item", {
							...paramsOf("dashboard", WIDGETS),
							from: "2026-12-01 00:00:00",
						}),
					).toContain("only since 2026-12-13T00:00:00.000Z")
				}),
			maple,
			NOW - DAY / 12,
		)
	})

	it.effect("compares only within the imported days when no live data moves", () =>
		withItems(
			(db) =>
				Effect.gen(function* () {
					yield* sql(
						db,
						"update migrations set scope = 'history', import_approved_at = '2026-12-20T12:00:00Z'",
					)
					expect(
						yield* refusal("compare_migration_item", paramsOf("dashboard", WIDGETS)),
					).toContain("to 2026-12-20T00:00:00.000Z. Compare a period within it")
					const within = { from: "2026-12-19 00:00:00", to: "2026-12-20 00:00:00" }
					expect((yield* compare("dashboard", WIDGETS, within)).item.state).toBe("matches")
				}),
			{ p95: 409, hasHistory: true },
		),
	)

	it.effect("lets only what uses data without history wait for a day of it", () =>
		withItems(
			() =>
				Effect.gen(function* () {
					const alert = paramsOf("alert", [{ name: "fired", value: 3 }])
					expect(yield* refusal("compare_migration_item", alert)).toContain(
						'"Checkout errors" uses data whose history is not in Maple, so both tools need a day of it first. Compare this one after 2026-12-21T10:00:00.000Z',
					)
					yield* compare("slo", [{ name: "attainment", value: 99.8 }])
					yield* compare("monitor", [{ name: "interval_seconds", value: 60 }])
					const last = yield* compare("dashboard", WIDGETS, { expected_last_hour: LAST_HOUR })
					expect(last.nextStep).toMatchObject({
						code: "waiting_for_rest",
						until: "2026-12-21T10:00:00.000Z",
					})
					expect(last.text).toContain("Come back after 2026-12-21T10:00:00.000Z")

					yield* TestClock.adjust("23 hours")
					const back = yield* compare("alert", [{ name: "fired", value: 3 }], {
						from: "2026-12-20 10:00:00",
						to: "2026-12-21 10:00:00",
					})
					expect(back.item.state).toBe("matches")
				}),
			{
				hasHistory: true,
				rule: new AlertRuleDocument({
					...rule,
					signalType: "raw_query",
					rawQuerySql: "SELECT avg(Value) AS value FROM metrics_gauge WHERE $__orgFilter",
					rawQueryReducer: "identity",
				}),
			},
			NOW - DAY / 12,
		),
	)

	it.effect("needs the right to read telemetry", () =>
		withItems(
			() =>
				Effect.gen(function* () {
					expect(
						yield* refusal("compare_migration_item", paramsOf("dashboard", WIDGETS)),
					).toContain("Read telemetry")
				}),
			{ permissions: ["integrations:manage"] },
		),
	)
})

describe("finish_migration_check", () => {
	it.effect("waits until everything is compared, then hands the alerts to the person", () =>
		withItems((db) =>
			Effect.gen(function* () {
				yield* compare("dashboard", WIDGETS)
				const early = yield* refusal("finish_migration_check", {})
				expect(early).toContain("Checkout errors")
				expect(early).not.toContain("Checkout overview")
				const listed = yield* call("get_migration", {})
				expect(listed.text).toMatchSnapshot("get_migration during the check")

				yield* compare("alert", [{ name: "fired", value: 3 }])
				yield* compare("slo", [{ name: "attainment", value: 99.8 }])
				yield* compare("monitor", [{ name: "interval_seconds", value: 60 }])
				yield* insertRule(db)
				yield* sql(
					db,
					`insert into migration_files (org_id, migration_id, tool, signal, day, part, state, records, bytes,
						imported_records, created_at, updated_at)
					select org_id, id, 'sentry', 'logs', day, 0, 'imported', 100, 1000, 100, now(), now()
					from migrations, (values ('2026-12-01'), ('2026-12-02'), ('2026-12-03')) as days(day)`,
				)
				yield* sql(
					db,
					`insert into migration_days (org_id, migration_id, tool, signal, day, parts, source_records,
						maple_records, updated_at)
					select org_id, id, 'sentry', 'logs', day, 1, 100, maple, now()
					from migrations, (values ('2026-12-01', 100), ('2026-12-02', 60), ('2026-12-03', null)) as days(day, maple)`,
				)
				const finished = yield* call("finish_migration_check", {
					summary: "p95 leaves out health checks",
				})
				expect(finished.text).toMatchSnapshot("finish_migration_check")
				const output = Schema.decodeUnknownSync(FinishMigrationCheckOutput)(finished.output)
				expect(output).toMatchObject({
					items: { matches: 3, differs: 1, accepted: 0 },
					days: { matching: 1, differing: 1, notCounted: 1 },
					nextStep: { code: "turn_on_alerts" },
				})
			}),
		),
	)
})
