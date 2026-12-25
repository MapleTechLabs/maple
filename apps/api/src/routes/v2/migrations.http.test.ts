import { expect, it } from "@effect/vitest"
import {
	Array as Arr,
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { AlertRuleDocument, AlertValidationError, OrgId } from "@maple/domain/http"
import { DISABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import {
	encodePublicId,
	MapleApiV2,
	PublicIdPrefixes,
	V2Migration,
	V2MigrationLookup,
	V2MigrationPrompt,
} from "@maple/domain/http/v2"
import { executeSql, testEdgeCache, useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { AlertsService } from "@maple/backend-alerting/AlertsService"
import { AuditLogService, makeMemoryAuditLog } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { CliDeviceAuthService } from "@maple/backend-core/auth/CliDeviceAuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { MigrationService } from "@maple/backend-core/migration/MigrationService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { HttpV2MigrationsLive } from "./migrations.http"
import { ApiV2RateLimiterAllowAllLayer, makeWarehouseServiceStub } from "./v2-test-support"

/** `/v2/migrations` end to end: who may start one, and what a person does with it. */

const freshDb = useFreshTestDb()

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3512",
			MCP_PORT: "3513",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_APP_BASE_URL: "https://app.example.com",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const RULES = {
	errors: "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7a1",
	latency: "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7a2",
	broken: "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7a3",
}
const RULE_TIME = "2026-12-10T10:00:00.000Z"
const ruleDocument = (id: string, enabled = false) =>
	Schema.decodeSync(AlertRuleDocument)({
		id,
		name: `Rule ${Str.takeRight(1)(id)}`,
		notes: null,
		notificationTemplate: null,
		enabled,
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
		thresholds: [
			{ severity: "critical", value: 0.05, upper: null, recoveryValue: null, destinationIds: [] },
		],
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
		createdAt: RULE_TIME,
		updatedAt: RULE_TIME,
		createdBy: "root",
		updatedBy: "root",
	})

/** Alert rules over the test database: only whether one is on is kept. `RULES.broken` can't be saved. */
const alertsStub = (testDb: TestDb) =>
	Layer.mergeAll(
		Layer.mock(AlertRulesService)({
			listRules: () => Effect.succeed({ rules: Arr.map(Rec.values(RULES), (id) => ruleDocument(id)) }),
		}),
		Layer.mock(AlertsService)({
			updateRule: (_org, _user, _permissions, id, request) =>
				id === RULES.broken
					? Effect.fail(
							new AlertValidationError({ message: "The rule has no query.", details: [] }),
						)
					: Effect.as(
							Effect.promise(() =>
								executeSql(testDb, "update alert_rules set enabled = $2 where id = $1", [
									id,
									request.enabled,
								]),
							),
							ruleDocument(id, request.enabled),
						),
		}),
	)

const makeHarness = (migrations = true) => {
	const testDb = freshDb()
	const auditLog = makeMemoryAuditLog()
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig()))
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		CliDeviceAuthService.layer,
		MigrationService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer, testEdgeCache(testDb))))

	const routes = HttpApiBuilder.layer(HttpApi.make("MapleApiV2").add(MapleApiV2.groups.migrations)).pipe(
		Layer.provide(HttpV2MigrationsLive),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provide(
			OrganizationFeatureFlagsService.fixed({ ...DISABLED_ORGANIZATION_FEATURE_FLAGS, migrations }),
		),
		Layer.provide(Layer.succeed(WarehouseQueryService, makeWarehouseServiceStub({}))),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provide(alertsStub(testDb)),
		Layer.provideMerge(Layer.succeed(AuditLogService, auditLog)),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)
	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const runtime = ManagedRuntime.make(servicesLive)

	const request = async (method: "GET" | "POST" | "PATCH", path: string, token: string, body?: unknown) => {
		const headers = new Headers({ authorization: `Bearer ${token}` })
		const init: RequestInit = { method, headers }
		if (body !== undefined) {
			headers.set("content-type", "application/json")
			init.body = JSON.stringify(body)
		}
		const response = await handler(new Request(`http://maple.test${path}`, init), Context.empty())
		const text = await response.text()
		return { status: response.status, body: text.length > 0 ? JSON.parse(text) : null }
	}

	const session = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const auth = yield* AuthService
				return (yield* auth.loginSelfHosted("test-root-password")).token
			}),
		)

	/** What `MAPLE_HANDOFF=<code> maple auth login` does: poll the device login with the code. */
	const signInCli = (code: string) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const cliAuth = yield* CliDeviceAuthService
				const polled = yield* cliAuth.poll(code)
				if (polled.status !== "complete")
					return yield* Effect.die(`handoff poll was ${polled.status}`)
				return polled
			}),
		)

	return {
		testDb,
		auditLog,
		request,
		session,
		signInCli,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

const withHarness = async (
	migrations: boolean,
	run: (harness: ReturnType<typeof makeHarness>) => Promise<void>,
) => {
	const harness = makeHarness(migrations)
	try {
		await run(harness)
	} finally {
		await harness.dispose()
	}
}

const ID = encodePublicId(PublicIdPrefixes.migration, "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8")

it("refuses every endpoint while the flag is off", () =>
	withHarness(false, async ({ request, session }) => {
		const token = await session()
		const answers = [
			await request("GET", "/v2/migrations", token),
			await request("GET", "/v2/migrations/current", token),
			await request("POST", "/v2/migrations", token),
			await request("GET", `/v2/migrations/${ID}`, token),
			await request("PATCH", `/v2/migrations/${ID}`, token, { end: "stop" }),
			await request("POST", `/v2/migrations/${ID}/alerts/enable`, token, {}),
			await request("GET", `/v2/migrations/${ID}/items`, token),
			await request("GET", `/v2/migrations/${ID}/days`, token),
		]
		for (const answer of answers) {
			expect(answer.status).toBe(403)
			expect(answer.body.error.code).toBe("migrations_disabled")
		}
	}))

it("a person starts a migration, their agent can read it but not start or change one", () =>
	withHarness(true, async ({ testDb, request, session, signInCli }) => {
		const token = await session()
		const current = async (by: string) =>
			Schema.decodeUnknownSync(V2MigrationLookup)(
				(await request("GET", "/v2/migrations/current", by)).body,
			).migration
		expect(await current(token)).toBeNull()

		const started = await request("POST", "/v2/migrations", token)
		expect(started.status).toBe(200)
		const prompt = Schema.decodeUnknownSync(V2MigrationPrompt)(started.body)
		expect(prompt.code).toMatch(/^maple_mg_/)

		const agent = await signInCli(prompt.code)
		expect((await current(agent.token))?.next_step.code).toBe("answer_questions")
		// A runner that waits only reads, and that shows that its agent is at work.
		await executeSql(
			testDb,
			"update migrations set scope = 'both', agent_last_seen_at = now() - interval '1 hour'",
			[],
		)
		expect((await current(token))?.next_step.code).toBe("agent_quiet")
		expect((await current(agent.token))?.next_step.code).toBe("finding_tools")
		expect((await request("POST", "/v2/migrations", agent.token)).status).toBe(403)
		// What a person decides on the page is not for the agent's key either.
		const path = `/v2/migrations/${encodePublicId(PublicIdPrefixes.migration, prompt.migration.id)}`
		expect((await request("PATCH", path, agent.token, { end: "stop" })).status).toBe(403)
		expect((await request("POST", `${path}/alerts/enable`, agent.token, {})).status).toBe(403)

		// Copying the prompt again joins the open migration with a new code.
		const again = Schema.decodeUnknownSync(V2MigrationPrompt)(
			(await request("POST", "/v2/migrations", token)).body,
		)
		expect(again.migration.id).toBe(prompt.migration.id)
		expect(again.code).not.toBe(prompt.code)
	}))

it("a person changes it, lists it and stops it", () =>
	withHarness(true, async ({ request, session }) => {
		const token = await session()
		const { migration } = Schema.decodeUnknownSync(V2MigrationPrompt)(
			(await request("POST", "/v2/migrations", token)).body,
		)
		const path = `/v2/migrations/${encodePublicId(PublicIdPrefixes.migration, migration.id)}`
		const patch = async (body: unknown) => request("PATCH", path, token, body)

		const changed = Schema.decodeUnknownSync(V2Migration)(
			(await patch({ history_selection: { logs: 7 } })).body,
		)
		expect(changed.history_selection.logs).toBe(7)
		expect((await patch({ history_selection: { logs: 12 } })).status).toBe(400)
		expect((await patch({ skip_tool: "sentry" })).status).toBe(400)
		expect((await patch({ end: "finish" })).status).toBe(409)
		expect((await patch({ end: "stop" })).status).toBe(200)
		expect((await patch({ end: "stop" })).status).toBe(409)

		expect((await request("GET", `${path}/items?kind=dashboard`, token)).body.data).toEqual([])
		expect((await request("GET", `${path}/days`, token)).body.data).toEqual([])
		const list = await request("GET", "/v2/migrations", token)
		expect(list.body.data[0].next_step.code).toBe("stopped")
		expect((await request("GET", `/v2/migrations/${ID}`, token)).status).toBe(404)
	}))

const ITEMS = {
	errors: "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7b1",
	latency: "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7b2",
	broken: "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7b3",
}
const insertAlert = async (
	testDb: TestDb,
	name: keyof typeof ITEMS,
	checkState: "matches" | "accepted" | "differs",
) => {
	await executeSql(
		testDb,
		`insert into alert_rules (id, org_id, name, enabled, severity, signal_type, comparator, threshold, thresholds_json,
			window_minutes, destination_ids_json, reducer, no_data_behavior, created_at, updated_at, created_by, updated_by)
		select $1, org_id, $2, false, 'critical', 'error_rate', 'gt', 1, '[]'::jsonb, 5, '[]'::jsonb, 'identity', 'skip',
			now(), now(), 'root', 'root' from migrations`,
		[RULES[name], name],
	)
	await executeSql(
		testDb,
		`insert into migration_items (id, org_id, migration_id, tool, kind, source_id, name, state, maple_id, check_state,
			created_at, updated_at)
		select $1, org_id, id, 'sentry', 'alert', $2, $2, 'created', $3, $4, now(), now() from migrations`,
		[ITEMS[name], name, RULES[name], checkState],
	)
}

it("a person turns on the alerts that match or were accepted", () =>
	withHarness(true, async ({ request, session, testDb, auditLog }) => {
		const token = await session()
		const { migration } = Schema.decodeUnknownSync(V2MigrationPrompt)(
			(await request("POST", "/v2/migrations", token)).body,
		)
		const path = `/v2/migrations/${encodePublicId(PublicIdPrefixes.migration, migration.id)}/alerts/enable`
		const itemId = (name: keyof typeof ITEMS) =>
			encodePublicId(PublicIdPrefixes.migrationItem, ITEMS[name])
		await insertAlert(testDb, "errors", "matches")
		await insertAlert(testDb, "latency", "differs")

		const differs = await request("POST", path, token, { item_ids: [itemId("latency")] })
		expect(differs.status).toBe(400)
		expect(differs.body.error.message).toContain("Accept the difference first")

		const none = Schema.decodeUnknownSync(V2Migration)(
			(await request("POST", path, token, { item_ids: [] })).body,
		)
		expect(none.alerts_to_turn_on).toHaveLength(1)

		const first = Schema.decodeUnknownSync(V2Migration)((await request("POST", path, token, {})).body)
		expect(first.alerts_to_turn_on).toEqual([])
		expect(first.activity[0]).toMatchObject({ actor: "person", text: "Turned on 1 alert" })
		const audited = await Effect.runPromise(
			auditLog.list(Schema.decodeSync(OrgId)("default"), {
				limit: 50,
				offset: 0,
				action: "alert_rule.updated",
			}),
		)
		expect(audited).toHaveLength(1)
		expect(audited[0]).toMatchObject({ metadata: { name: "Rule 1" } })

		// One that can't be saved does not keep the others off, and says why once it is alone.
		await executeSql(
			testDb,
			"update migration_items set check_state = 'accepted' where name = 'latency'",
			[],
		)
		await insertAlert(testDb, "broken", "matches")
		const partly = Schema.decodeUnknownSync(V2Migration)((await request("POST", path, token, {})).body)
		expect(Arr.map(partly.alerts_to_turn_on, (alert) => alert.name)).toEqual(["broken"])
		const alone = await request("POST", path, token, {})
		expect(alone.status).toBe(400)
		expect(alone.body.error.message).toContain("The rule has no query.")
	}))
