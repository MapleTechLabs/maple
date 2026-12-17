import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import * as Policy from "@maple/domain/policy"
import { LiveActivitiesService } from "@maple/backend/services/push/LiveActivitiesService"
import { MobileDevicesService } from "@maple/backend/services/push/MobileDevicesService"
import { ApnsClient } from "@maple/backend/platform/Apns"
import { MobilePushService } from "@maple/backend/services/push/MobilePushService"
import { OrgMembershipService } from "@maple/backend/services/auth/OrgMembershipService"
import { AlertMemberNotifier } from "@maple/backend/services/alerts/AlertMemberNotifier"
import { ChatAlertPoster } from "@maple/backend/services/alerts/ChatAlertPoster"
import { afterEach, assert, describe, expect, it } from "@effect/vitest"
import {
	DateTime,
	Clock,
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Option,
	Schema,
	Array as Arr,
	String as Str,
	Order,
} from "effect"
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import {
	AlertMemberDirectoryUnavailableError,
	AlertSilenceId,
	IntegrationsRevokedError,
	OrgId,
	UserId,
	WarehouseQuotaExceededError,
} from "@maple/domain/http"
import { AlertSilencePublicId, encodePublicId, MapleApiV2 } from "@maple/domain/http/v2"
import { BucketCacheService } from "@maple/query-engine/caching"
import { EdgeCacheService } from "@maple/cache"
import { CacheBackendLive } from "@maple/backend/platform/CacheBackendLive"
import { EmailService } from "@maple/backend/platform/EmailService"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { ApiAuthorizationV2Live } from "@maple/backend/services/auth/ApiAuthorizationV2Live"
import { AuditLogService, makeMemoryAuditLog } from "@maple/backend/services/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend/services/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend/services/dashboards/SharedDashboardService"
import { AlertRuntime, AlertsService } from "@maple/backend/services/alerts/AlertsService"
import { AlertIncidentLifecycle } from "@maple/backend/services/alerts/AlertIncidentLifecycle"
import { AlertIncidentResolver } from "@maple/backend/services/alerts/AlertIncidentResolver"
import { UptimeAlertSource } from "@maple/backend/services/uptime/UptimeAlertSource"
import { AnomalyAlertSource } from "@maple/backend/services/alerts/anomaly/AnomalyAlertSource"
import { SloAlertSource } from "@maple/backend/services/slos/SloAlertSource"
import { AuditTrailService } from "@maple/backend/services/audit-trail/AuditTrailService"
import { CostBudgetSource } from "@maple/backend/services/cost/CostBudgetSource"
import { AlertDestinationDelivery } from "@maple/backend/services/alerts/AlertDestinationDelivery"
import { AlertDestinationsService } from "@maple/backend/services/alerts/AlertDestinationsService"
import { AlertReadModelsService } from "@maple/backend/services/alerts/AlertReadModelsService"
import { AlertRulesService } from "@maple/backend/services/alerts/AlertRulesService"
import {
	LinearOAuthService,
	type LinearOAuthServiceApi,
} from "@maple/backend/services/auth/LinearOAuthService"
import { LinearIssueTracker } from "@maple/backend/services/alerts/LinearIssueTracker"
import { OrgClickHouseRuntimeConfig } from "@maple/backend/services/org/OrgClickHouseRuntimeConfig"
import { OrgMembersService, type OrgMembersServiceApi } from "@maple/backend/services/org/OrgMembersService"
import { QueryEngineService } from "@maple/backend/services/warehouse/QueryEngineService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import {
	ApiV2RateLimiterAllowAllLayer,
	makeWarehouseServiceStub,
	OrgMembersServiceStubLayer,
} from "./v2-test-support"
import type {
	CompiledQueryStub,
	WarehouseServiceStubOverrides,
} from "@maple/backend/testing/warehouse-test-support"
import { AlertIncidentAckService } from "@maple/backend/services/alerts/AlertIncidentAckService"
import { AlertIncidentPagesService } from "@maple/backend/services/alerts/AlertIncidentPagesService"
import { EscalationChainsService } from "@maple/backend/services/alerts/EscalationChainsService"
import { OnCallSchedulesService } from "@maple/backend/services/alerts/OnCallSchedulesService"
import { AlertSilencesService } from "@maple/backend/services/alerts/AlertSilencesService"
import { AlertMaintenanceWindowsService } from "@maple/backend/services/alerts/AlertMaintenanceWindowsService"
import { HttpV2AlertDeliveriesLive } from "./alert-deliveries.http"
import { HttpV2WidgetPagesLive } from "./widget-pages.http"
import { HttpV2AlertDestinationsLive } from "./alert-destinations.http"
import { HttpV2AlertIncidentsLive } from "./alert-incidents.http"
import { HttpV2EscalationChainsLive } from "./escalation-chains.http"
import { HttpV2OnCallOverviewLive, HttpV2WidgetOnCallLive } from "./oncall-overview.http"
import { HttpV2OnCallSchedulesLive } from "./oncall-schedules.http"
import { HttpV2AlertSilencesLive } from "./alert-silences.http"
import { HttpV2AlertMaintenanceWindowsLive } from "./alert-maintenance-windows.http"
import { HttpV2AlertRulesLive } from "./alert-rules.http"
import { InvestigationService } from "@maple/backend/services/errors/InvestigationService"
import { compiledQueryOf } from "@maple/query-engine/execution"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { SloReadService } from "@maple/backend/services/slos/SloReadService"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3480",
			MCP_PORT: "3481",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

/** The v2 alert CRUD endpoints never reach the warehouse; stub it inert. */
const noRows: CompiledQueryStub = (_tenant, compiled) =>
	compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie)

/** The empty warehouse, with some methods replaced by a test that observes or fills them. */
const warehouseStubWith = (overrides: WarehouseServiceStubOverrides = {}) =>
	makeWarehouseServiceStub({
		query: () => Effect.die(new Error("unexpected warehouse pipe query")),
		rawSqlQuery: () => Effect.succeed([]),
		compiledQuery: noRows,
		compiledQueryFirst: () => Effect.die(new Error("unexpected compiled query")),
		ingest: () => Effect.void,
		...overrides,
	})

const warehouseStub = warehouseStubWith()

// The wire fields these tests read off list responses, decoded rather than read off untyped JSON.
const decodeIncidents = Schema.decodeUnknownSync(
	Schema.Struct({
		data: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				status: Schema.String,
				dedupe_key: Schema.String,
				labels: Schema.optionalKey(Schema.Unknown),
				acknowledged_at: Schema.optionalKey(Schema.Unknown),
				escalation: Schema.optionalKey(Schema.Unknown),
			}),
		),
	}),
)
const decodeIncidentEvents = Schema.decodeUnknownSync(
	Schema.Struct({ data: Schema.Array(Schema.Struct({ type: Schema.String, source: Schema.String })) }),
)
const OncallShift = Schema.Struct({ user_id: Schema.String, starts_at: Schema.String })
const decodeOncallSchedules = Schema.decodeUnknownSync(
	Schema.Struct({
		schedules: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				on_call_now: Schema.NullOr(OncallShift),
				next: Schema.NullOr(OncallShift),
			}),
		),
	}),
)
const decodeMyShifts = Schema.decodeUnknownSync(
	Schema.Struct({ my_shifts: Schema.Array(Schema.Struct({ starts_at: Schema.String })) }),
)

const makeHarness = (
	warehouseService: WarehouseQueryServiceApi = warehouseStub,
	linearOAuthService?: LinearOAuthServiceApi,
	orgMembersService?: Partial<OrgMembersServiceApi>,
	/** The member directory the incident routes name people from; empty when not given. */
	incidentDirectory?: OrgMembersServiceApi,
) => {
	const testDb = createTestDb(createdDbs)
	const configLive = testConfig()
	const envLive = EnvTestLive.pipe(Layer.provide(configLive))
	const orgProductLive = OrgProductService.layer.pipe(Layer.provide(envLive))
	const warehouseLive = Layer.succeed(WarehouseQueryService, warehouseService)
	const edgeCacheLive = EdgeCacheService.layer.pipe(Layer.provide(CacheBackendLive))
	const bucketCacheLive = BucketCacheService.layer.pipe(Layer.provide(edgeCacheLive))
	const queryEngineLive = Layer.effect(QueryEngineService, QueryEngineService.make).pipe(
		Layer.provide(warehouseLive),
		Layer.provide(edgeCacheLive),
		Layer.provide(bucketCacheLive),
		Layer.provide(configLive),
	)
	const runtimeLive = Layer.succeed(AlertRuntime, {
		now: Clock.currentTimeMillis,
		makeUuid: () => crypto.randomUUID(),
		deliveryTimeoutMs: () => 15_000,
		schedulerTickBudgetMs: () => 25_000,
		schedulerEvalTimeoutMs: () => 15_000,
		schedulerSpreadMs: () => 0,
	})
	const linearOAuthLive =
		linearOAuthService === undefined
			? LinearOAuthService.layer.pipe(Layer.provide(Layer.mergeAll(envLive, testDb.layer)))
			: Layer.succeed(LinearOAuthService, linearOAuthService)
	const linearIssuesLive = Layer.effect(LinearIssueTracker, LinearIssueTracker.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(Layer.mergeAll(linearOAuthLive, testDb.layer)),
	)
	const emailLive = Layer.succeed(EmailService, {
		isConfigured: false,
		send: () => Effect.void,
	})
	const orgMembersLive = Layer.mock(OrgMembersService)(
		orgMembersService ?? { resolveMembers: () => Effect.succeed([]) },
	)
	// Held by AlertsService only to hand an autonomous investigation turn its `submit_diagnosis`
	// tool; nothing in these tests starts one. The real layer is cheap — Env plus the database.
	const investigationsLive = InvestigationService.layer.pipe(
		Layer.provide(Layer.mergeAll(envLive, testDb.layer)),
	)
	const orgChSettingsLive = OrgClickHouseRuntimeConfig.layer.pipe(
		Layer.provide(Layer.mergeAll(envLive, testDb.layer, edgeCacheLive)),
	)
	const destinationDeliveryLive = Layer.effect(
		AlertDestinationDelivery,
		AlertDestinationDelivery.make,
	).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(ChatAlertPoster.layer),
		Layer.provide(
			Layer.mergeAll(envLive, testDb.layer, runtimeLive, linearIssuesLive, emailLive, orgProductLive),
		),
	)
	const alertDestinationsLive = Layer.effect(AlertDestinationsService, AlertDestinationsService.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(ChatAlertPoster.layer),
		Layer.provide(
			Layer.mergeAll(
				envLive,
				testDb.layer,
				runtimeLive,
				linearOAuthLive,
				orgMembersLive,
				destinationDeliveryLive,
			),
		),
	)
	const alertReadModelsLive = Layer.effect(AlertReadModelsService, AlertReadModelsService.make).pipe(
		Layer.provide(Layer.mergeAll(testDb.layer, warehouseLive)),
	)
	const alertRulesLive = AlertRulesService.layer.pipe(
		Layer.provide(Layer.mergeAll(testDb.layer, runtimeLive)),
	)
	// Incident pushes and the pages a chain step sends to a person's phone.
	const mobilePushLive = Layer.effect(MobilePushService, MobilePushService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				ApnsClient.layer,
				MobileDevicesService.layer,
				LiveActivitiesService.layer,
				Layer.mock(OrgMembershipService)({ directory: "none" }),
			),
		),
	)
	const alertsLive = Layer.effect(AlertsService, AlertsService.make).pipe(
		Layer.provide(Layer.mergeAll(InvestigationStarter.layer, OrganizationFeatureFlagsService.allEnabled)),
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(ChatAlertPoster.layer),
		Layer.provide(mobilePushLive),
		Layer.provide(
			Layer.mergeAll(
				envLive,
				testDb.layer,
				queryEngineLive,
				warehouseLive,
				runtimeLive,
				destinationDeliveryLive,
				linearOAuthLive,
				orgProductLive,
				orgMembersLive,
				orgChSettingsLive,
				investigationsLive,
				alertDestinationsLive,
				alertReadModelsLive,
				alertRulesLive,
				Layer.effect(AlertMemberNotifier, AlertMemberNotifier.make).pipe(
					Layer.provide(ChatAlertPoster.layer),
					Layer.provide(mobilePushLive),
					Layer.provide(
						Layer.mergeAll(
							envLive,
							testDb.layer,
							runtimeLive,
							emailLive,
							orgMembersLive,
							orgProductLive,
						),
					),
				),
				UptimeAlertSource.layer.pipe(Layer.provide(testDb.layer)),
				AnomalyAlertSource.layer.pipe(Layer.provide(testDb.layer)),
				Layer.effect(SloAlertSource, SloAlertSource.make).pipe(
					Layer.provide(Layer.effect(SloReadService, SloReadService.make)),
					Layer.provide(Layer.mergeAll(testDb.layer, warehouseLive)),
				),
				Layer.effect(AuditTrailService, AuditTrailService.make).pipe(Layer.provide(warehouseLive)),
				Layer.effect(CostBudgetSource, CostBudgetSource.make).pipe(
					Layer.provide(Layer.mergeAll(testDb.layer, warehouseLive, queryEngineLive)),
				),
			),
		),
	)
	const alertIncidentLifecycleLive = Layer.effect(AlertIncidentLifecycle, AlertIncidentLifecycle.make).pipe(
		Layer.provide(mobilePushLive),
		Layer.provide(
			Layer.mergeAll(
				envLive,
				testDb.layer,
				runtimeLive,
				warehouseLive,
				alertReadModelsLive,
				orgProductLive,
			),
		),
	)
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
		alertDestinationsLive,
		alertReadModelsLive,
		alertRulesLive,
		alertIncidentLifecycleLive,
		alertsLive,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))

	const auditLog = makeMemoryAuditLog()
	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(
			MapleApiV2.groups.alertDeliveries,
			MapleApiV2.groups.alertRules,
			MapleApiV2.groups.alertDestinations,
			MapleApiV2.groups.alertIncidents,
			MapleApiV2.groups.widgetPages,
			MapleApiV2.groups.escalationChains,
			MapleApiV2.groups.oncallSchedules,
			MapleApiV2.groups.oncallOverview,
			MapleApiV2.groups.widgetOnCall,
			MapleApiV2.groups.alertSilences,
			MapleApiV2.groups.alertMaintenanceWindows,
		),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				HttpV2AlertDeliveriesLive,
				HttpV2AlertRulesLive,
				HttpV2AlertDestinationsLive,
				// The empty member directory: API keys are named by their label, and every paged user is accepted.
				HttpV2AlertIncidentsLive.pipe(
					Layer.provide(
						Layer.mergeAll(
							Layer.effect(AlertIncidentAckService, AlertIncidentAckService.make),
							Layer.effect(AlertIncidentResolver, AlertIncidentResolver.make),
							Layer.effect(AlertIncidentPagesService, AlertIncidentPagesService.make).pipe(
								Layer.provide(
									incidentDirectory === undefined
										? OrgMembersServiceStubLayer
										: Layer.succeed(OrgMembersService, incidentDirectory),
								),
							),
						),
					),
				),
				HttpV2WidgetPagesLive.pipe(
					Layer.provide(
						Layer.mergeAll(
							Layer.effect(AlertIncidentAckService, AlertIncidentAckService.make),
							Layer.effect(AlertIncidentPagesService, AlertIncidentPagesService.make),
						),
					),
				),
				HttpV2EscalationChainsLive.pipe(
					Layer.provide(Layer.effect(EscalationChainsService, EscalationChainsService.make)),
				),
				Layer.mergeAll(
					HttpV2OnCallSchedulesLive,
					HttpV2OnCallOverviewLive,
					HttpV2WidgetOnCallLive,
				).pipe(Layer.provide(Layer.effect(OnCallSchedulesService, OnCallSchedulesService.make))),
				HttpV2AlertSilencesLive.pipe(Layer.provide(AlertSilencesService.layer)),
				HttpV2AlertMaintenanceWindowsLive.pipe(Layer.provide(AlertMaintenanceWindowsService.layer)),
			).pipe(Layer.provide(OrgMembersServiceStubLayer)),
		),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(Layer.succeed(AuditLogService, auditLog)),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)
	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{
			disableLogger: true,
		},
	)
	const runtime = ManagedRuntime.make(servicesLive)
	const ORG = Schema.decodeSync(OrgId)("org_alerts_e2e")
	const USER = Schema.decodeSync(UserId)("user_alerts_e2e")

	/** A key with `scopes`, pinned to a custom role holding `permissions` when given. */
	const bootstrapKey = (scopes?: ReadonlyArray<string>, permissions?: ReadonlyArray<Policy.Permission>) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, USER, {
					name: "alerts-test",
					...(scopes === undefined ? undefined : { scopes }),
					...(permissions === undefined
						? undefined
						: {
								metadataJson: {
									source: "maple_cli",
									roles: ["org:custom"],
									deviceName: "laptop",
									permissions: Policy.encodePermissions(permissions),
								},
							}),
				})
			}),
		)

	const bootstrapSession = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* AuthService
				return (yield* service.loginSelfHosted("test-root-password")).token
			}),
		)

	const request = async (
		method: string,
		path: string,
		token: string,
		body?: unknown,
		headers?: Record<string, string>,
	) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					...(body !== undefined ? { "content-type": "application/json" } : undefined),
					...headers,
				},
				...(body === undefined ? undefined : { body: JSON.stringify(body) }),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) }
	}

	return {
		bootstrapKey,
		bootstrapSession,
		request,
		auditEntries: () => Effect.runPromise(auditLog.list(ORG, { limit: 100, offset: 0 })),
		testDb,
		listAuditEntries: (filters: Partial<Parameters<typeof auditLog.list>[1]> = {}) =>
			runtime.runPromise(auditLog.list(ORG, { offset: 0, limit: 50, ...filters })),
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

describe("v2 alerts over HTTP", () => {
	const createWebhookAndRule = async (harness: ReturnType<typeof makeHarness>, token: string) => {
		const destination = await harness.request("POST", "/v2/alerts/destinations", token, {
			type: "webhook",
			name: "Ops hook",
			url: "https://example.com/hooks/maple",
		})
		const rule = await harness.request("POST", "/v2/alerts/rules", token, {
			name: "Checkout error rate",
			severity: "critical",
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.05,
			window_minutes: 5,
			destination_ids: [destination.body.id],
		})
		return { destination, rule }
	}

	it("supports destination + rule CRUD with v2 wire conventions", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])

		const destCreated = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Ops hook",
			url: "https://example.com/hooks/maple",
		})
		expect(destCreated.status).toBe(200)
		expect(destCreated.body.object).toBe("alert_destination")
		expect(destCreated.body.id).toMatch(/^dest_/)
		expect(destCreated.body.type).toBe("webhook")
		expect(destCreated.body.txid).toMatch(/^\d+$/)
		// Secrets never round-trip: only the redacted summary comes back.
		expect(JSON.stringify(destCreated.body)).not.toContain("signing")
		expect("url" in destCreated.body).toBe(false)

		const destId: string = destCreated.body.id

		const destUpdated = await harness.request("PATCH", `/v2/alerts/destinations/${destId}`, key.secret, {
			type: "webhook",
			name: "Primary ops hook",
		})
		expect(destUpdated.status).toBe(200)
		expect(destUpdated.body.name).toBe("Primary ops hook")
		expect(destUpdated.body.txid).toMatch(/^\d+$/)

		const ruleCreated = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Checkout error rate",
			severity: "critical",
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.05,
			window_minutes: 5,
			destination_ids: [destId],
			tags: ["payments"],
		})
		expect(ruleCreated.status).toBe(200)
		expect(ruleCreated.body.object).toBe("alert_rule")
		expect(ruleCreated.body.id).toMatch(/^alrt_/)
		expect(ruleCreated.body.destination_ids).toEqual([destId])
		expect(ruleCreated.body.no_data_behavior).toBe("skip")
		expect(ruleCreated.body.txid).toMatch(/^\d+$/)
		expect("signalType" in ruleCreated.body).toBe(false)

		const ruleId: string = ruleCreated.body.id

		const listed = await harness.request("GET", "/v2/alerts/rules?limit=1", key.secret)
		expect(listed.status).toBe(200)
		expect(listed.body).toMatchObject({ object: "list", has_more: false, next_cursor: null })
		expect(listed.body.data[0].id).toBe(ruleId)
		expect("txid" in listed.body.data[0]).toBe(false)

		const retrieved = await harness.request("GET", `/v2/alerts/rules/${ruleId}`, key.secret)
		expect(retrieved.status).toBe(200)
		expect(retrieved.body.name).toBe("Checkout error rate")

		// PATCH is a true partial update: pausing the rule keeps the condition.
		const patched = await harness.request("PATCH", `/v2/alerts/rules/${ruleId}`, key.secret, {
			enabled: false,
		})
		expect(patched.status).toBe(200)
		expect(patched.body.enabled).toBe(false)
		expect(patched.body.threshold).toBe(0.05)
		expect(patched.body.tags).toEqual(["payments"])
		expect(patched.body.txid).toMatch(/^\d+$/)

		const checks = await harness.request("GET", `/v2/alerts/rules/${ruleId}/checks`, key.secret)
		expect(checks.status).toBe(200)
		expect(checks.body).toMatchObject({ object: "list", data: [], has_more: false })
		const summary = await harness.request(
			"GET",
			`/v2/alerts/rules/${ruleId}/checks/summary?since=2025-01-01T00%3A00%3A00.000Z&until=2025-12-31T00%3A00%3A00.000Z`,
			key.secret,
		)
		expect(summary.status).toBe(200)
		expect(summary.body).toMatchObject({
			object: "alert_check.summary",
			top_group_keys: [],
			totals: { total: 0 },
			points: [],
		})
		expect(summary.body.bucket_seconds).toBeGreaterThan(0)
		expect((364 * 24 * 60 * 60) / summary.body.bucket_seconds).toBeLessThanOrEqual(720)

		const incidents = await harness.request("GET", "/v2/alerts/incidents", key.secret)
		expect(incidents.status).toBe(200)
		expect(incidents.body).toMatchObject({ object: "list", data: [] })

		// A destination referenced by a rule cannot be deleted.
		const conflicted = await harness.request("DELETE", `/v2/alerts/destinations/${destId}`, key.secret)
		expect(conflicted.status).toBe(409)
		expect(conflicted.body.error).toMatchObject({
			type: "conflict_error",
			code: "alert_destination_in_use",
		})

		const ruleDeleted = await harness.request("DELETE", `/v2/alerts/rules/${ruleId}`, key.secret)
		expect(ruleDeleted.status).toBe(200)
		expect(ruleDeleted.body).toMatchObject({ id: ruleId, object: "alert_rule", deleted: true })

		const destDeleted = await harness.request("DELETE", `/v2/alerts/destinations/${destId}`, key.secret)
		expect(destDeleted.status).toBe(200)
		expect(destDeleted.body).toMatchObject({ id: destId, object: "alert_destination", deleted: true })
		expect(destDeleted.body.txid).toMatch(/^\d+$/)

		const missing = await harness.request("GET", `/v2/alerts/rules/${ruleId}`, key.secret)
		expect(missing.status).toBe(404)
		expect(missing.body.error).toMatchObject({ type: "not_found_error", code: "alert_rule_not_found" })

		await harness.dispose()
	})

	it("returns last_evaluated_at for a healthy rule from list, retrieve and PATCH", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const { rule } = await createWebhookAndRule(harness, key.secret)
		expect(rule.status).toBe(200)
		expect(rule.body.last_evaluated_at).toBeNull()

		await executeSql(
			harness.testDb,
			`insert into alert_rule_states (org_id, rule_id, group_key, last_evaluated_at, updated_at)
			 select org_id, id, '__total__', timestamptz '2026-07-31 12:00:00+00', timestamptz '2026-07-31 12:00:00+00'
			 from alert_rules where org_id = 'org_alerts_e2e'`,
		)

		const evaluatedAt = "2026-07-31T12:00:00.000Z"
		const listed = await harness.request("GET", "/v2/alerts/rules", key.secret)
		expect(listed.body.data[0].last_evaluated_at).toBe(evaluatedAt)
		expect(listed.body.data[0].last_evaluation_error).toBeNull()
		const retrieved = await harness.request("GET", `/v2/alerts/rules/${rule.body.id}`, key.secret)
		expect(retrieved.body.last_evaluated_at).toBe(evaluatedAt)
		const patched = await harness.request("PATCH", `/v2/alerts/rules/${rule.body.id}`, key.secret, {
			name: "Checkout errors",
		})
		expect(patched.status).toBe(200)
		expect(patched.body.last_evaluated_at).toBe(evaluatedAt)

		await harness.dispose()
	})

	it("paginates delivery history beyond the first 100 rows", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		await createWebhookAndRule(harness, key.secret)

		await executeSql(
			harness.testDb,
			`insert into alert_delivery_events (
				id, org_id, rule_id, destination_id, delivery_key, event_type,
				attempt_number, status, scheduled_at, payload_json, created_at, updated_at
			)
			select
				'00000000-0000-4000-8000-' || lpad(series::text, 12, '0'),
				rules.org_id, rules.id, destinations.id, 'delivery-' || series,
				'trigger', 1, 'success',
				timestamp '2026-07-31 12:00:00+00' - series * interval '1 second',
				'{}'::jsonb,
				timestamp '2026-07-31 12:00:00+00' - series * interval '1 second',
				timestamp '2026-07-31 12:00:00+00' - series * interval '1 second'
			from generate_series(1, 105) as series
			cross join lateral (
				select id, org_id from alert_rules where org_id = 'org_alerts_e2e' limit 1
			) as rules
			cross join lateral (
				select id from alert_destinations where org_id = 'org_alerts_e2e' limit 1
			) as destinations`,
		)
		await executeSql(
			harness.testDb,
			`insert into alert_delivery_events (
				id, org_id, rule_id, destination_id, delivery_key, event_type,
				attempt_number, status, scheduled_at, payload_json, created_at, updated_at
			) values (
				'00000000-0000-4000-9000-000000000001', 'org_other',
				'00000000-0000-4000-9000-000000000002', '00000000-0000-4000-9000-000000000003',
				'foreign-delivery', 'trigger', 1, 'success', timestamp '2026-08-01 12:00:00+00',
				'{}'::jsonb, timestamp '2026-08-01 12:00:00+00', timestamp '2026-08-01 12:00:00+00'
			)`,
		)

		// An internal PagerDuty acknowledgement sync is not a notification: the public list leaves it out.
		await executeSql(
			harness.testDb,
			`insert into alert_delivery_events (
				id, org_id, rule_id, destination_id, delivery_key, event_type,
				attempt_number, status, scheduled_at, payload_json, created_at, updated_at
			)
			select '00000000-0000-4000-9000-0000000000ac', rules.org_id, rules.id, destinations.id,
				'ack-sync', 'acknowledge', 1, 'success', timestamp '2026-08-02 12:00:00+00', '{}'::jsonb,
				timestamp '2026-08-02 12:00:00+00', timestamp '2026-08-02 12:00:00+00'
			from (select id, org_id from alert_rules where org_id = 'org_alerts_e2e' limit 1) as rules
			cross join (select id from alert_destinations where org_id = 'org_alerts_e2e' limit 1) as destinations`,
		)
		const first = await harness.request("GET", "/v2/alerts/deliveries?limit=60", key.secret)
		expect(first.status).toBe(200)
		expect(first.body.data).toHaveLength(60)
		expect(first.body.has_more).toBe(true)
		expect(first.body.next_cursor).toEqual(expect.any(String))
		expect(first.body.data[0].id).toMatch(/^evt_/)
		expect(first.body.data[0].scheduled_at > first.body.data[1].scheduled_at).toBe(true)

		const second = await harness.request(
			"GET",
			`/v2/alerts/deliveries?limit=60&cursor=${encodeURIComponent(first.body.next_cursor)}`,
			key.secret,
		)
		expect(second.status).toBe(200)
		expect(second.body.data).toHaveLength(45)
		expect(second.body.has_more).toBe(false)
		expect(second.body.next_cursor).toBeNull()
		expect(new Set(Arr.map([...first.body.data, ...second.body.data], (item) => item.id)).size).toBe(105)
		expect(
			Arr.some(
				[...first.body.data, ...second.body.data],
				(item) => item.delivery_key === "foreign-delivery" || item.delivery_key === "ack-sync",
			),
		).toBe(false)

		await harness.dispose()
	})

	it("clears stored raw SQL when a rule switches to a structured signal", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const destination = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Raw transition hook",
			url: "https://example.com/hooks/raw-transition",
		})
		expect(destination.status).toBe(200)

		const created = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Raw transition rule",
			severity: "warning",
			signal_type: "raw_query",
			raw_query_sql:
				"SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			raw_query_reducer: "max",
			comparator: "gt",
			threshold: 10,
			window_minutes: 5,
			destination_ids: [destination.body.id],
		})
		expect(created.status, JSON.stringify(created.body)).toBe(200)
		expect(created.body.raw_query_sql).toContain("$__orgFilter")

		const patched = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			signal_type: "error_rate",
		})
		expect(patched.status, JSON.stringify(patched.body)).toBe(200)
		expect(patched.body.signal_type).toBe("error_rate")
		expect(patched.body.raw_query_sql).toBeNull()
		expect(patched.body.raw_query_reducer).toBeNull()
		await harness.dispose()
	})

	it("clears the upper threshold when a rule leaves a range comparator", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const destination = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Range transition hook",
			url: "https://example.com/hooks/range-transition",
		})
		expect(destination.status).toBe(200)

		const created = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Range transition rule",
			severity: "warning",
			signal_type: "error_rate",
			comparator: "between",
			threshold: 1,
			threshold_upper: 10,
			window_minutes: 5,
			destination_ids: [destination.body.id],
		})
		expect(created.status, JSON.stringify(created.body)).toBe(200)

		const patched = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			comparator: "gt",
		})
		expect(patched.status, JSON.stringify(patched.body)).toBe(200)
		expect(patched.body.comparator).toBe("gt")
		expect(patched.body.threshold_upper).toBeNull()

		// A bound sent explicitly is validated, not silently dropped.
		const explicit = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			threshold_upper: 5,
		})
		expect(explicit.status, JSON.stringify(explicit.body)).toBe(400)
		await harness.dispose()
	})

	it("rejects hidden raw SQL on structured rules", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const response = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Disguised raw rule",
			severity: "warning",
			signal_type: "error_rate",
			raw_query_sql: "SELECT count() AS value FROM traces WHERE $__orgFilter",
			comparator: "gt",
			threshold: 0.1,
			window_minutes: 5,
			destination_ids: [],
		})
		expect(response.status).toBe(400)
		expect(response.body.error).toMatchObject({ type: "invalid_request_error" })
		await harness.dispose()
	})

	it("returns the exact rule-destination tag for a missing destination_id", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const destination = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Temporary destination",
			url: "https://example.com/hooks/temporary",
		})
		expect(destination.status).toBe(200)
		const removed = await harness.request(
			"DELETE",
			`/v2/alerts/destinations/${destination.body.id}`,
			key.secret,
		)
		expect(removed.status).toBe(200)

		const response = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Missing destination",
			severity: "warning",
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.1,
			window_minutes: 5,
			destination_ids: [destination.body.id],
		})
		expect(response.status).toBe(404)
		expect(response.body.error).toMatchObject({
			_tag: "@maple/http/errors/AlertRuleDestinationNotFoundError",
			code: "alert_rule_destination_not_found",
			param: "destination_ids",
		})

		await harness.dispose()
	})

	it("keeps a rule's check interval through PATCH until it is set or cleared", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const destination = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Ops hook",
			url: "https://example.com/hooks/maple",
		})
		const created = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Hourly error rate",
			signal_type: "error_rate",
			severity: "warning",
			comparator: "gt",
			threshold: 0.05,
			window_minutes: 60,
			evaluation_interval_minutes: 30,
			destination_ids: [destination.body.id],
		})
		expect(created.status, JSON.stringify(created.body)).toBe(200)
		expect(created.body.evaluation_interval_minutes).toBe(30)

		const renamed = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			name: "Renamed",
		})
		expect(renamed.body.evaluation_interval_minutes).toBe(30)

		const tooShort = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			window_minutes: 15,
		})
		expect(tooShort.status).toBe(400)
		expect(JSON.stringify(tooShort.body)).toContain("evaluationIntervalMinutes")

		const cleared = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			window_minutes: 15,
			evaluation_interval_minutes: null,
		})
		expect(cleared.status, JSON.stringify(cleared.body)).toBe(200)
		expect(cleared.body.evaluation_interval_minutes).toBeNull()

		await harness.dispose()
	})

	it("round-trips an anomaly rule's anomaly_signals and keeps them through PATCH", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const { rule: errorRate } = await createWebhookAndRule(harness, key.secret)
		expect(errorRate.body).not.toHaveProperty("anomaly_signals")

		const created = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Checkout anomalies",
			signal_type: "anomaly",
			severity: "critical",
			comparator: "gte",
			window_minutes: 5,
			service_names: ["checkout"],
			anomaly_signals: ["error_rate", "latency_p95"],
			destination_ids: [errorRate.body.destination_ids[0]],
		})
		expect(created.status, JSON.stringify(created.body)).toBe(200)
		expect(created.body.anomaly_signals).toEqual(["error_rate", "latency_p95"])

		const renamed = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			name: "Renamed anomalies",
		})
		expect(renamed.status, JSON.stringify(renamed.body)).toBe(200)
		expect(renamed.body.anomaly_signals).toEqual(["error_rate", "latency_p95"])

		const widened = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			anomaly_signals: [],
		})
		expect(widened.body.anomaly_signals).toEqual([])

		const misplaced = await harness.request(
			"PATCH",
			`/v2/alerts/rules/${errorRate.body.id}`,
			key.secret,
			{
				anomaly_signals: ["throughput"],
			},
		)
		expect(misplaced.status).toBe(400)

		await harness.dispose()
	})

	it("keeps a rule's severity tiers through PATCH and rejects single-threshold edits on them", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const destination = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Ops hook",
			url: "https://example.com/hooks/maple",
		})
		const pager = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Pager hook",
			url: "https://example.com/hooks/pager",
		})
		const tiers = [
			{
				severity: "warning",
				value: 0.02,
				upper: null,
				recovery_value: 0.015,
				destination_ids: [destination.body.id],
				escalation_chain_id: null,
			},
			{
				severity: "critical",
				value: 0.05,
				upper: null,
				recovery_value: null,
				destination_ids: [pager.body.id],
				escalation_chain_id: null,
			},
		]
		const created = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Checkout error rate tiers",
			signal_type: "error_rate",
			comparator: "gt",
			window_minutes: 5,
			thresholds: tiers,
			consecutive_breaches_required: 3,
			breaches_out_of: 5,
		})
		expect(created.status).toBe(200)
		expect(created.body.thresholds).toEqual(tiers)
		expect(created.body.severity).toBe("critical")
		expect(created.body.threshold).toBe(0.02)
		expect(created.body.breaches_out_of).toBe(5)

		const toggled = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			enabled: false,
		})
		expect(toggled.status).toBe(200)
		expect(toggled.body.thresholds).toEqual(tiers)
		expect(toggled.body.breaches_out_of).toBe(5)

		const ambiguous = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			threshold: 0.1,
		})
		expect(ambiguous.status).toBe(400)
		expect(JSON.stringify(ambiguous.body)).toContain("thresholds")

		// Echoing the derived single-threshold fields back unchanged is not an edit.
		const echoed = await harness.request("PATCH", `/v2/alerts/rules/${created.body.id}`, key.secret, {
			name: "Echoed",
			severity: created.body.severity,
			threshold: created.body.threshold,
			threshold_upper: created.body.threshold_upper,
			destination_ids: [...created.body.destination_ids].reverse(),
		})
		expect(echoed.status, JSON.stringify(echoed.body)).toBe(200)
		expect(echoed.body.name).toBe("Echoed")
		expect(echoed.body.thresholds).toEqual(tiers)
		expect(echoed.body).toMatchObject({
			severity: "critical",
			threshold: 0.02,
			threshold_upper: null,
			breaches_out_of: 5,
		})
		expect([...echoed.body.destination_ids].sort()).toEqual([destination.body.id, pager.body.id].sort())
		expect(echoed.body.severity).toBe(created.body.severity)
		expect(echoed.body.threshold).toBe(created.body.threshold)
		expect(echoed.body.threshold_upper).toBe(created.body.threshold_upper)
		expect(echoed.body.breaches_out_of).toBe(5)
		expect(echoed.body.destination_ids).toEqual(created.body.destination_ids)

		await harness.dispose()
	})

	it("reads omitted tier bounds as null and names what an invalid rule got wrong", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const destination = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Ops hook",
			url: "https://example.com/hooks/maple",
		})
		const created = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Bare tier",
			signal_type: "error_rate",
			comparator: "gt",
			window_minutes: 5,
			thresholds: [{ severity: "warning", value: 0.02, destination_ids: [destination.body.id] }],
		})
		expect(created.status, JSON.stringify(created.body)).toBe(200)
		expect(created.body.thresholds).toEqual([
			{
				severity: "warning",
				value: 0.02,
				upper: null,
				recovery_value: null,
				destination_ids: [destination.body.id],
				escalation_chain_id: null,
			},
		])

		const missingUpper = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Open range",
			signal_type: "error_rate",
			comparator: "between",
			window_minutes: 5,
			thresholds: [{ severity: "warning", value: 0.02, destination_ids: [destination.body.id] }],
		})
		expect(missingUpper.status).toBe(400)
		expect(missingUpper.body.error.message).toContain("is required for between / not_between comparators")

		await harness.dispose()
	})

	it("reports malformed stored rules as a redacted storage failure", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const created = await createWebhookAndRule(harness, key.secret)
		expect(created.rule.status).toBe(200)
		await executeSql(
			harness.testDb,
			`update alert_rules set thresholds_json = '[{"severity":"not-a-severity","value":1,"upper":null,"recoveryValue":null,"destinationIds":[]}]'::jsonb where org_id = $1`,
			["org_alerts_e2e"],
		)

		const response = await harness.request("GET", "/v2/alerts/rules", key.secret)
		expect(response.status).toBe(500)
		expect(response.body.error).toMatchObject({
			_tag: "@maple/http/errors/AlertRuleStoredConfigInvalidError",
			code: "alert_rule_stored_config_invalid",
			retryable: false,
			recovery: "contact_support",
		})
		expect(JSON.stringify(response.body)).not.toContain("not-a-severity")

		await harness.dispose()
	})

	it("does not erase malformed optional stored rule fields", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const created = await createWebhookAndRule(harness, key.secret)
		expect(created.rule.status).toBe(200)

		await executeSql(harness.testDb, "update alert_rules set tags_json = '{}'::jsonb where org_id = $1", [
			"org_alerts_e2e",
		])

		const response = await harness.request("GET", `/v2/alerts/rules/${created.rule.body.id}`, key.secret)
		expect(response.status).toBe(500)
		expect(response.body.error).toMatchObject({
			_tag: "@maple/http/errors/AlertRuleStoredConfigInvalidError",
			code: "alert_rule_stored_config_invalid",
		})
		expect(JSON.stringify(response.body)).not.toContain("tags_json")

		await harness.dispose()
	})

	it("refuses to delete a destination when stored rule references cannot be decoded", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const created = await createWebhookAndRule(harness, key.secret)
		expect(created.destination.status).toBe(200)
		expect(created.rule.status).toBe(200)

		await executeSql(
			harness.testDb,
			"update alert_rules set destination_ids_json = '{}'::jsonb where org_id = $1",
			["org_alerts_e2e"],
		)

		const response = await harness.request(
			"DELETE",
			`/v2/alerts/destinations/${created.destination.body.id}`,
			key.secret,
		)
		expect(response.status).toBe(500)
		expect(response.body.error).toMatchObject({
			_tag: "@maple/http/errors/AlertRuleStoredConfigInvalidError",
			code: "alert_rule_stored_config_invalid",
			retryable: false,
			recovery: "contact_support",
		})
		expect(JSON.stringify(response.body)).not.toContain("destination_ids")

		const destination = await harness.request(
			"GET",
			`/v2/alerts/destinations/${created.destination.body.id}`,
			key.secret,
		)
		expect(destination.status).toBe(200)

		await harness.dispose()
	})

	it("blocks raw SQL preview for non-admin keys without querying the warehouse", async () => {
		let warehouseCalls = 0
		const harness = makeHarness(
			warehouseStubWith({
				rawSqlQuery: () => {
					warehouseCalls += 1
					return Effect.succeed([{ value: 42 }])
				},
			}),
		)
		// Preview needs only `alerts:read`, but replaying a raw_query rule executes
		// user-authored ClickHouse — the same capability creating one requires. A
		// read-only key must not get there via preview.
		const key = await harness.bootstrapKey(["alerts:read"])
		const response = await harness.request("POST", "/v2/alerts/rules/preview", key.secret, {
			rule: {
				name: "Raw preview",
				severity: "warning",
				signal_type: "raw_query",
				raw_query_sql:
					"SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
				raw_query_reducer: "max",
				comparator: "gt",
				threshold: 10,
				window_minutes: 5,
				destination_ids: [],
			},
			start_time: "2026-01-01T00:00:00.000Z",
			end_time: "2026-01-01T00:30:00.000Z",
		})
		expect(response.status).toBe(403)
		expect(warehouseCalls).toBe(0)
		await harness.dispose()
	})

	const rawPreview = {
		rule: {
			name: "Raw preview",
			severity: "warning",
			signal_type: "raw_query",
			raw_query_sql:
				"SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			raw_query_reducer: "max",
			comparator: "gt",
			threshold: 10,
			window_minutes: 5,
			destination_ids: [],
		},
		start_time: "2026-01-01T00:00:00.000Z",
		end_time: "2026-01-01T00:30:00.000Z",
	}

	it("previews a raw SQL rule for a role that runs SQL but cannot manage alerts", async () => {
		let warehouseCalls = 0
		const harness = makeHarness(
			warehouseStubWith({
				rawSqlQuery: () => {
					warehouseCalls += 1
					return Effect.succeed([{ value: 42 }])
				},
			}),
		)
		const key = await harness.bootstrapKey(undefined, ["telemetry:read", "query:sql"])
		const response = await harness.request("POST", "/v2/alerts/rules/preview", key.secret, rawPreview)
		expect(response.status).toBe(200)
		expect(warehouseCalls).toBeGreaterThan(0)

		const auditEntries = await harness.listAuditEntries({ action: "telemetry.read" })
		expect(auditEntries.length).toBeGreaterThanOrEqual(1)
		expect(auditEntries[0]?.action).toBe("telemetry.read")
		expect(auditEntries[0]?.outcome).toBe("allowed")

		const save = await harness.request("POST", "/v2/alerts/rules", key.secret, rawPreview.rule)
		expect(save.status).toBe(403)
		await harness.dispose()
	})

	it("refuses a raw SQL preview to a role that reads telemetry but cannot run SQL", async () => {
		let warehouseCalls = 0
		const harness = makeHarness(
			warehouseStubWith({
				rawSqlQuery: () => {
					warehouseCalls += 1
					return Effect.succeed([{ value: 42 }])
				},
			}),
		)
		const key = await harness.bootstrapKey(undefined, ["telemetry:read", "alerts:manage"])
		const response = await harness.request("POST", "/v2/alerts/rules/preview", key.secret, rawPreview)
		expect(response.status).toBe(403)
		expect(warehouseCalls).toBe(0)
		await harness.dispose()
	})

	const errorRatePreview = {
		rule: {
			name: "Error rate preview",
			severity: "warning",
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 5,
			window_minutes: 5,
			destination_ids: [],
		},
		start_time: "2026-01-01T00:00:00.000Z",
		end_time: "2026-01-01T00:30:00.000Z",
	}

	it("refuses a preview to a key that cannot read the telemetry the rule queries", async () => {
		let warehouseCalls = 0
		const harness = makeHarness(
			warehouseStubWith({
				compiledQuery: (tenant, compiled) => {
					warehouseCalls += 1
					return noRows(tenant, compiled)
				},
			}),
		)
		// The preview returns what the query measured, grouped however the caller chose,
		// so an alerts-only key would otherwise read traces it was never granted.
		const key = await harness.bootstrapKey(["alerts:write"])
		const response = await harness.request(
			"POST",
			"/v2/alerts/rules/preview",
			key.secret,
			errorRatePreview,
		)
		expect(response.status).toBe(403)
		expect(warehouseCalls).toBe(0)
		await harness.dispose()
	})

	const logsBuilderPreview = {
		rule: {
			name: "Logs builder preview",
			severity: "warning",
			signal_type: "builder_query",
			query_builder_draft: { id: "q", name: "A", dataSource: "logs", aggregation: "count" },
			comparator: "gt",
			threshold: 10,
			window_minutes: 5,
			destination_ids: [],
		},
		start_time: "2026-01-01T00:00:00.000Z",
		end_time: "2026-01-01T00:30:00.000Z",
	}

	it("refuses a logs builder preview to a key that reads only traces", async () => {
		let warehouseCalls = 0
		const harness = makeHarness(
			warehouseStubWith({
				compiledQuery: (tenant, compiled) => {
					warehouseCalls += 1
					return noRows(tenant, compiled)
				},
			}),
		)
		const key = await harness.bootstrapKey(["alerts:write", "traces:read"])
		const response = await harness.request(
			"POST",
			"/v2/alerts/rules/preview",
			key.secret,
			logsBuilderPreview,
		)
		expect(response.status).toBe(403)
		expect(warehouseCalls).toBe(0)
		await harness.dispose()
	})

	it("refuses a rule test to a key that cannot read the telemetry the rule queries", async () => {
		let warehouseCalls = 0
		const harness = makeHarness(
			warehouseStubWith({
				compiledQuery: (tenant, compiled) => {
					warehouseCalls += 1
					return noRows(tenant, compiled)
				},
			}),
		)
		const key = await harness.bootstrapKey(["alerts:write", "traces:read"])
		const response = await harness.request("POST", "/v2/alerts/rules/test", key.secret, {
			rule: logsBuilderPreview.rule,
			send_notification: false,
		})
		expect(response.status).toBe(403)
		expect(warehouseCalls).toBe(0)
		await harness.dispose()
	})

	it("refuses a rule test, which answers with live data, to a role that cannot read telemetry", async () => {
		let warehouseCalls = 0
		const harness = makeHarness(
			warehouseStubWith({
				compiledQuery: (tenant, compiled) => {
					warehouseCalls += 1
					return noRows(tenant, compiled)
				},
			}),
		)
		// Not alerts:manage alone: every permission that acts on alerts implies telemetry:read.
		const key = await harness.bootstrapKey(["alerts:write", "traces:read"], ["billing:manage"])
		const response = await harness.request("POST", "/v2/alerts/rules/test", key.secret, {
			rule: errorRatePreview.rule,
			send_notification: false,
		})
		expect(response.status).toBe(403)
		expect(response.body.error.message).toBe(Policy.denialFor("telemetry:read").message)
		expect(warehouseCalls).toBe(0)
		await harness.dispose()
	})

	it("refuses a raw SQL rule to a role that manages alerts but cannot run SQL", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(
			["alerts:write", "traces:read", "logs:read", "metrics:read"],
			["telemetry:read", "alerts:manage"],
		)
		const destination = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Ops hook",
			url: "https://example.com/hooks/maple",
		})
		const rule = {
			severity: "warning",
			comparator: "gt",
			threshold: 10,
			window_minutes: 5,
			destination_ids: [destination.body.id],
		}
		const raw = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			...rule,
			name: "Raw rule",
			signal_type: "raw_query",
			raw_query_sql:
				"SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
		})
		expect([raw.status, raw.body.error.code]).toEqual([403, "alert_forbidden"])
		// The same role writes a builder rule: only the raw SQL is refused.
		const builder = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			...rule,
			name: "Error rate rule",
			signal_type: "error_rate",
		})
		expect(builder.status).toBe(200)
		await harness.dispose()
	})

	it("refuses a raw SQL preview to a key missing one telemetry family", async () => {
		let warehouseCalls = 0
		const harness = makeHarness(
			warehouseStubWith({
				rawSqlQuery: () => {
					warehouseCalls += 1
					return Effect.succeed([])
				},
			}),
		)
		const key = await harness.bootstrapKey(["alerts:write", "traces:read", "logs:read"])
		const response = await harness.request("POST", "/v2/alerts/rules/preview", key.secret, {
			rule: {
				name: "Raw preview",
				severity: "warning",
				signal_type: "raw_query",
				raw_query_sql:
					"SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
				raw_query_reducer: "max",
				comparator: "gt",
				threshold: 10,
				window_minutes: 5,
				destination_ids: [],
			},
			start_time: "2026-01-01T00:00:00.000Z",
			end_time: "2026-01-01T00:30:00.000Z",
		})
		expect(response.status).toBe(403)
		expect(warehouseCalls).toBe(0)
		await harness.dispose()
	})

	it("previews a raw SQL alert for keys that can write alerts and read all telemetry", async () => {
		const harness = makeHarness(
			warehouseStubWith({
				rawSqlQuery: () =>
					Effect.succeed([{ bucket: "2026-01-01 00:10:00", value: 42, samples: 20 }]),
			}),
		)
		const key = await harness.bootstrapKey(["alerts:write", "traces:read", "logs:read", "metrics:read"])
		const response = await harness.request("POST", "/v2/alerts/rules/preview", key.secret, {
			rule: {
				name: "Raw preview",
				severity: "warning",
				signal_type: "raw_query",
				raw_query_sql:
					"SELECT $__timeGroup(Timestamp) AS bucket, count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY bucket",
				raw_query_reducer: "max",
				comparator: "gt",
				threshold: 10,
				window_minutes: 5,
				destination_ids: [],
			},
			start_time: "2026-01-01T00:00:00.000Z",
			end_time: "2026-01-01T00:30:00.000Z",
		})
		expect(response.status).toBe(200)
		expect(response.body.object).toBe("alert_rule.preview")
		expect(response.body.series.length).toBeGreaterThan(0)
		// A 5-minute window is checked every minute, whose limit is 5s.
		expect(response.body.query_timing).toMatchObject({
			failure: null,
			interval_minutes: 1,
			limit_ms: 5000,
			probe_limit_ms: 25000,
		})
		expect(response.body.query_timing.fits_interval_minutes).toContain(1)
		await harness.dispose()
	})

	it("previews a raw SQL alert too heavy to chart with its one-check timing and series_failure", async () => {
		// The chart reads the requested 2026 range; the timing probe reads the latest window.
		const harness = makeHarness(
			warehouseStubWith({
				rawSqlQuery: (_tenant, sql) =>
					Str.includes("2026-01-01")(sql)
						? Effect.fail(
								new WarehouseQuotaExceededError({
									message: "Memory limit exceeded",
									pipeName: "rawSqlQuery",
									setting: "max_memory_usage",
								}),
							)
						: Effect.succeed([{ value: 1, samples: 1 }]),
			}),
		)
		const key = await harness.bootstrapKey(["alerts:write", "traces:read", "logs:read", "metrics:read"])
		const response = await harness.request("POST", "/v2/alerts/rules/preview", key.secret, {
			rule: {
				name: "Heavy raw preview",
				severity: "warning",
				signal_type: "raw_query",
				raw_query_sql:
					"SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
				comparator: "gt",
				threshold: 10,
				window_minutes: 5,
				destination_ids: [],
			},
			start_time: "2026-01-01T00:00:00.000Z",
			end_time: "2026-01-01T00:30:00.000Z",
		})
		expect(response.status, JSON.stringify(response.body)).toBe(200)
		expect(response.body.series_failure).toBe("query_too_much_memory")
		expect(response.body.series).toEqual([])
		expect(response.body.query_timing).toMatchObject({ failure: null })
		await harness.dispose()
	})

	it("paginates alert checks beyond the former 2,000-row window", async () => {
		const checkRows = Array.from({ length: 2_005 }, (_, index) => {
			const timestamp = DateTime.formatIso(
				DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + (2_005 - index) * 1_000),
			)
			return {
				timestamp,
				groupKey: `service=api-${Str.padStart(4, "0")(String(index))}`,
				status: "healthy",
				signalType: "error_rate",
				comparator: "gt",
				threshold: 0.05,
				observedValue: 0.01,
				sampleCount: 100,
				windowMinutes: 5,
				windowStart: timestamp,
				windowEnd: timestamp,
				consecutiveBreaches: 0,
				consecutiveHealthy: 1,
				incidentId: null,
				incidentTransition: "none",
				evaluationDurationMs: 8,
				errorMessage: null,
				errorCategory: "",
				skipReason: "",
				level: "",
			}
		})
		const pagedWarehouse = warehouseStubWith({
			compiledQuery: (_tenant, compiled, options) => {
				if (options?.context !== "listAlertChecks")
					return compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie)
				const limit = Number(/LIMIT\s+(\d+)/i.exec(compiledQueryOf(compiled).sql)?.[1] ?? 100)
				const before = /Timestamp < '([^']+)'/i.exec(compiledQueryOf(compiled).sql)?.[1]
				const status = /Status = '([^']+)'/i.exec(compiledQueryOf(compiled).sql)?.[1]
				const beforeMs =
					before === undefined ? undefined : Date.parse(`${Str.replace(" ", "T")(before)}Z`)
				const rows = Arr.filter(
					checkRows,
					(row) =>
						(beforeMs === undefined || Date.parse(row.timestamp) < beforeMs) &&
						(status === undefined || row.status === status),
				)
				return compiledQueryOf(compiled).decodeRows(rows.slice(0, limit)).pipe(Effect.orDie)
			},
		})
		const harness = makeHarness(pagedWarehouse)
		const key = await harness.bootstrapKey(["alerts:write"])
		const destination = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Pagination hook",
			url: "https://example.com/hooks/pagination",
		})
		expect(destination.status).toBe(200)
		const created = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Pagination rule",
			severity: "warning",
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.05,
			window_minutes: 5,
			destination_ids: [destination.body.id],
		})
		expect(created.status, JSON.stringify(created.body)).toBe(200)

		let cursor: string | null = null
		const seen = new Set<string>()
		do {
			const suffix = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`
			const page = await harness.request(
				"GET",
				`/v2/alerts/rules/${created.body.id}/checks?limit=100${suffix}`,
				key.secret,
			)
			expect(page.status).toBe(200)
			for (const check of page.body.data) seen.add(`${check.timestamp}:${check.group_key}`)
			cursor = page.body.next_cursor
		} while (cursor !== null)

		expect(seen.size).toBe(2_005)

		const filtered = await harness.request(
			"GET",
			`/v2/alerts/rules/${created.body.id}/checks?limit=10&status=healthy`,
			key.secret,
		)
		expect(filtered.status).toBe(200)
		expect(filtered.body.data).toHaveLength(10)
		expect(filtered.body.data.every((check: { status: string }) => check.status === "healthy")).toBe(true)
		await harness.dispose()
	})

	it("preserves the exact Linear integration failure on destination create", async () => {
		const unavailable = () => Effect.die("unexpected Linear OAuth method")
		const linearOAuth: LinearOAuthServiceApi = {
			startConnect: unavailable,
			completeConnect: unavailable,
			getStatus: unavailable,
			getFeatures: unavailable,
			setFeatures: unavailable,
			withAccessToken: unavailable,
			listTeams: unavailable,
			getTeam: () =>
				Effect.fail(
					new IntegrationsRevokedError({
						message: "Linear rejected the access token, reconnect required",
					}),
				),
			disconnect: unavailable,
		}
		const harness = makeHarness(warehouseStub, linearOAuth)
		const key = await harness.bootstrapKey(["alerts:write"])

		const response = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "linear",
			name: "Linear incidents",
			team_id: "9cfb482a-81e3-4154-b5b9-2c805e70a02d",
		})

		expect(response.status).toBe(401)
		expect(response.body.error._tag).toBe("@maple/http/errors/IntegrationsRevokedError")
		await harness.dispose()
	})

	it("preserves a member-directory outage on email destination create", async () => {
		const orgMembers: Partial<OrgMembersServiceApi> = {
			resolveMembers: () =>
				Effect.fail(
					new AlertMemberDirectoryUnavailableError({
						message: "Clerk member lookup failed",
						cause: new Error("Clerk unavailable"),
					}),
				),
		}
		const harness = makeHarness(warehouseStub, undefined, orgMembers)
		const key = await harness.bootstrapKey(["alerts:write"])

		const response = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "email",
			name: "On-call email",
			member_user_ids: ["user_2Nk8mXqPfR3yZ1aB4cD5eF6g"],
		})

		expect(response.status).toBe(503)
		expect(response.body.error._tag).toBe("@maple/http/errors/AlertMemberDirectoryUnavailableError")
		expect(JSON.stringify(response.body)).not.toContain("Clerk")
		await harness.dispose()
	})

	it("preserves exact stored destination failures through the HTTP envelope", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])

		const invalidConfig = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Invalid stored config",
			url: "https://example.com/hooks/invalid-config",
		})
		expect(invalidConfig.status).toBe(200)
		await executeSql(
			harness.testDb,
			"update alert_destinations set config_json = '{}'::jsonb where name = $1",
			["Invalid stored config"],
		)
		const invalidConfigList = await harness.request("GET", "/v2/alerts/destinations", key.secret)
		expect(invalidConfigList.status).toBe(500)
		expect(invalidConfigList.body.error._tag).toBe(
			"@maple/http/errors/AlertDestinationStoredConfigInvalidError",
		)

		const invalidConfigTest = await harness.request(
			"POST",
			`/v2/alerts/destinations/${invalidConfig.body.id}/test`,
			key.secret,
		)
		expect(invalidConfigTest.status).toBe(500)
		expect(invalidConfigTest.body.error).toMatchObject({
			_tag: "@maple/http/errors/AlertDestinationStoredConfigInvalidError",
			code: "alert_destination_stored_config_invalid",
			retryable: false,
			recovery: "contact_support",
		})
		expect(JSON.stringify(invalidConfigTest.body)).not.toContain("public_config")

		const unreadableSecret = await harness.request("POST", "/v2/alerts/destinations", key.secret, {
			type: "webhook",
			name: "Unreadable stored secret",
			url: "https://example.com/hooks/unreadable-secret",
		})
		expect(unreadableSecret.status).toBe(200)
		await executeSql(harness.testDb, "update alert_destinations set secret_tag = '' where name = $1", [
			"Unreadable stored secret",
		])

		const unreadableSecretTest = await harness.request(
			"POST",
			`/v2/alerts/destinations/${unreadableSecret.body.id}/test`,
			key.secret,
		)
		expect(unreadableSecretTest.status).toBe(500)
		expect(unreadableSecretTest.body.error).toMatchObject({
			_tag: "@maple/http/errors/AlertDestinationDecryptionError",
			code: "alert_destination_decryption_failed",
			retryable: false,
			recovery: "contact_support",
		})
		expect(JSON.stringify(unreadableSecretTest.body)).not.toContain("Decryption failed")

		await harness.dispose()
	})

	it("lists an incident's labels, and omits them when none are recorded", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		await createWebhookAndRule(harness, key.secret)
		await executeSql(
			harness.testDb,
			`insert into alert_incidents (
				id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
				comparator, threshold, first_triggered_at, last_triggered_at, resolved_at, dedupe_key,
				labels_json, created_at, updated_at
			)
			select v.id, rules.org_id, rules.id, v.id, 'Checkout error rate', '__total__', 'error_rate',
				'critical', v.status, 'gt', 0.05, now(), now(), v.resolved_at, v.id, v.labels, now(), now()
			from (values
				('00000000-0000-4000-8000-0000000000b1', 'open', null::timestamptz,
					'{"service":"checkout","environment":"production"}'::jsonb),
				('00000000-0000-4000-8000-0000000000b2', 'resolved', now(), null::jsonb)
			) as v(id, status, resolved_at, labels)
			cross join lateral (
				select id, org_id from alert_rules where org_id = 'org_alerts_e2e' limit 1
			) as rules`,
		)
		const list = await harness.request("GET", "/v2/alerts/incidents", key.secret)
		expect(list.status).toBe(200)
		const labelsByKey = Arr.map(decodeIncidents(list.body).data, (incident) => [
			incident.dedupe_key,
			incident.labels,
		])
		expect(labelsByKey).toEqual(
			expect.arrayContaining([
				["00000000-0000-4000-8000-0000000000b1", { service: "checkout", environment: "production" }],
				["00000000-0000-4000-8000-0000000000b2", undefined],
			]),
		)
	})

	it("acknowledges and unacknowledges an open incident and lists its events", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const readOnly = await harness.bootstrapKey(["alerts:read"])
		await createWebhookAndRule(harness, key.secret)
		await executeSql(
			harness.testDb,
			`insert into alert_incidents (
				id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
				comparator, threshold, first_triggered_at, last_triggered_at, resolved_at, dedupe_key,
				created_at, updated_at
			)
			select v.id, rules.org_id, rules.id, v.id, 'Checkout error rate', '__total__', 'error_rate',
				'critical', v.status, 'gt', 0.05, now(), now(), v.resolved_at, v.id, now(), now()
			from (values
				('00000000-0000-4000-8000-0000000000a1', 'open', null::timestamptz),
				('00000000-0000-4000-8000-0000000000a2', 'resolved', now())
			) as v(id, status, resolved_at)
			cross join lateral (
				select id, org_id from alert_rules where org_id = 'org_alerts_e2e' limit 1
			) as rules`,
		)
		const list = await harness.request("GET", "/v2/alerts/incidents?status=open", key.secret)
		const open = Arr.findFirst(decodeIncidents(list.body).data, (incident) => incident.status === "open")
		const openId: string = open._tag === "Some" ? open.value.id : ""
		expect(open._tag === "Some" && open.value.acknowledged_at).toBeNull()

		const acked = await harness.request("POST", `/v2/alerts/incidents/${openId}/acknowledge`, key.secret)
		expect(acked.status).toBe(200)
		expect(acked.body.status).toBe("open")
		expect(acked.body.acknowledged_at).toEqual(expect.any(String))
		// An API key is not a person: it is named by its label and has no user.
		expect(acked.body.acknowledged_by).toEqual({ user_id: null, name: "alerts-test" })
		expect(acked.body.acknowledged_via).toBe("api")

		const unacknowledgedOnly = await harness.request(
			"GET",
			"/v2/alerts/incidents?acknowledged=false",
			key.secret,
		)
		expect(unacknowledgedOnly.body.data).toEqual([])
		const acknowledgedOnly = await harness.request(
			"GET",
			"/v2/alerts/incidents?acknowledged=true",
			key.secret,
		)
		expect(Arr.map(decodeIncidents(acknowledgedOnly.body).data, (incident) => incident.id)).toEqual([
			openId,
		])

		// alerts:read can see the history but not change it.
		const denied = await harness.request(
			"POST",
			`/v2/alerts/incidents/${openId}/unacknowledge`,
			readOnly.secret,
		)
		expect(denied.status).toBe(403)

		const unacked = await harness.request(
			"POST",
			`/v2/alerts/incidents/${openId}/unacknowledge`,
			key.secret,
		)
		expect(unacked.status).toBe(200)
		expect(unacked.body.acknowledged_at).toBeNull()
		expect(unacked.body.acknowledged_by).toBeNull()

		const incidentAudit = Arr.filter(
			await harness.auditEntries(),
			(entry) => entry.resourceType === "alert_incident",
		)
		expect(Arr.map(incidentAudit, (entry) => entry.action).sort()).toEqual([
			"alert_incident.acknowledged",
			"alert_incident.unacknowledged",
		])
		expect(Arr.map(incidentAudit, (entry) => [entry.resourceId, entry.actorLabel])).toEqual([
			[openId, "alerts-test"],
			[openId, "alerts-test"],
		])

		const events = await harness.request("GET", `/v2/alerts/incidents/${openId}/events`, readOnly.secret)
		expect(events.status).toBe(200)
		expect(Arr.map(decodeIncidentEvents(events.body).data, (event) => event.type)).toEqual([
			"acknowledged",
			"unacknowledged",
		])
		expect(events.body.data[0]).toMatchObject({
			object: "alert_incident_event",
			incident_id: openId,
			actor: { user_id: null, name: "alerts-test" },
			source: "api",
		})
		expect(events.body.data[0].id).toMatch(/^evt_/)

		const all = await harness.request("GET", "/v2/alerts/incidents", key.secret)
		const resolved = Arr.findFirst(
			decodeIncidents(all.body).data,
			(incident) => incident.status === "resolved",
		)
		const resolvedId: string = resolved._tag === "Some" ? resolved.value.id : ""
		const conflict = await harness.request(
			"POST",
			`/v2/alerts/incidents/${resolvedId}/acknowledge`,
			key.secret,
		)
		expect(conflict.status).toBe(409)
		expect(conflict.body.error).toMatchObject({ code: "alert_incident_resolved" })

		const missing = await harness.request(
			"POST",
			"/v2/alerts/incidents/inc_tC4d9V79DCDzgbGKhAnff9/acknowledge",
			key.secret,
		)
		expect(missing.status).toBe(404)

		await harness.dispose()
	})

	it("resolves an open incident by hand, records who, and refuses a second resolve", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const readOnly = await harness.bootstrapKey(["alerts:read"])
		await createWebhookAndRule(harness, key.secret)
		await executeSql(
			harness.testDb,
			`insert into alert_incidents (
				id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
				comparator, threshold, first_triggered_at, last_triggered_at, resolved_at, dedupe_key,
				created_at, updated_at
			)
			select '00000000-0000-4000-8000-0000000000d1', rules.org_id, rules.id, 'manual-resolve',
				'Checkout error rate', '__total__', 'error_rate', 'critical', 'open', 'gt', 0.05, now(), now(),
				null, 'manual-resolve', now(), now()
			from alert_rules as rules where rules.org_id = 'org_alerts_e2e' limit 1`,
		)
		const list = await harness.request("GET", "/v2/alerts/incidents?status=open", key.secret)
		const openId: string = list.body.data[0]?.id ?? ""

		const refused = await harness.request(
			"POST",
			`/v2/alerts/incidents/${openId}/resolve`,
			readOnly.secret,
		)
		expect(refused.status).toBe(403)

		const resolved = await harness.request("POST", `/v2/alerts/incidents/${openId}/resolve`, key.secret)
		expect(resolved.status).toBe(200)
		expect(resolved.body).toMatchObject({ id: openId, status: "resolved" })
		expect(resolved.body.resolved_at).toEqual(expect.any(String))

		const events = await harness.request("GET", `/v2/alerts/incidents/${openId}/events`, readOnly.secret)
		expect(events.body.data).toMatchObject([
			{ type: "resolved", actor: { user_id: null, name: "alerts-test" }, source: "api" },
		])

		const again = await harness.request("POST", `/v2/alerts/incidents/${openId}/resolve`, key.secret)
		expect(again.status).toBe(409)
		expect(again.body.error).toMatchObject({ code: "alert_incident_resolved" })

		const missing = await harness.request(
			"POST",
			"/v2/alerts/incidents/inc_tC4d9V79DCDzgbGKhAnff9/resolve",
			key.secret,
		)
		expect(missing.status).toBe(404)

		await harness.dispose()
	})

	it("reads an incident's latest escalation run on retrieve and list, and null without one", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		await createWebhookAndRule(harness, key.secret)
		await executeSql(
			harness.testDb,
			`insert into alert_incidents (
				id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
				comparator, threshold, first_triggered_at, last_triggered_at, resolved_at, dedupe_key,
				created_at, updated_at
			)
			select v.id, rules.org_id, rules.id, v.id, 'Checkout error rate', v.group_key, 'error_rate',
				'critical', 'open', 'gt', 0.05, now(), now(), null, v.id, now(), now()
			from (values
				('00000000-0000-4000-8000-0000000000b1', 'checkout'),
				('00000000-0000-4000-8000-0000000000b2', 'payments')
			) as v(id, group_key)
			cross join lateral (
				select id, org_id from alert_rules where org_id = 'org_alerts_e2e' limit 1
			) as rules`,
		)
		const steps = JSON.stringify([
			{
				targets: [{ type: "destination", destinationId: "00000000-0000-4000-8000-0000000000d1" }],
				waitMinutes: 10,
			},
			{
				targets: [{ type: "destination", destinationId: "00000000-0000-4000-8000-0000000000d2" }],
				waitMinutes: 15,
			},
			{
				targets: [{ type: "destination", destinationId: "00000000-0000-4000-8000-0000000000d3" }],
				waitMinutes: 5,
			},
		])
		// An older superseded run and the live one: the read shows the newer.
		await executeSql(
			harness.testDb,
			`insert into alert_escalation_runs (
				id, org_id, incident_id, chain_id, chain_name, severity, steps_json, repeat_count,
				step_index, pass_index, next_step_at, status, payload_json, steps_sent, created_at, updated_at
			) values
				('00000000-0000-4000-8000-0000000000c1', 'org_alerts_e2e', '00000000-0000-4000-8000-0000000000b1',
					'00000000-0000-4000-8000-0000000000e1', 'Old chain', 'warning', '${steps}'::jsonb, 0,
					1, 0, '2026-11-06T14:00:00.000Z', 'superseded', '{}'::jsonb, 1,
					'2026-11-06T13:00:00.000Z', '2026-11-06T13:00:00.000Z'),
				('00000000-0000-4000-8000-0000000000c2', 'org_alerts_e2e', '00000000-0000-4000-8000-0000000000b1',
					'00000000-0000-4000-8000-0000000000e2', 'Checkout on-call', 'critical', '${steps}'::jsonb, 1,
					1, 0, '2026-11-06T14:25:00.000Z', 'active', '{}'::jsonb, 1,
					'2026-11-06T14:10:00.000Z', '2026-11-06T14:10:00.000Z')`,
		)
		const list = await harness.request("GET", "/v2/alerts/incidents?status=open", key.secret)
		expect(list.status).toBe(200)
		const incidents = decodeIncidents(list.body).data
		const without = Arr.filter(incidents, (incident) => incident.escalation === null)
		const withRuns = Arr.filter(incidents, (incident) => incident.escalation !== null)
		expect(without).toHaveLength(1)
		expect(withRuns).toHaveLength(1)
		const [withRun] = withRuns
		assert.isDefined(withRun)
		const expected = {
			chain_id: expect.stringMatching(/^esc_/),
			chain_name: "Checkout on-call",
			status: "active",
			step: 2,
			step_count: 3,
			pass: 1,
			pass_count: 2,
			steps_sent: 1,
			next_step_at: "2026-11-06T14:25:00.000Z",
			// The next step only notifies a destination.
			next_step_people: [],
		}
		expect(withRun.escalation).toEqual(expected)

		const retrieved = await harness.request("GET", `/v2/alerts/incidents/${withRun.id}`, key.secret)
		expect(retrieved.status).toBe(200)
		expect(retrieved.body.escalation).toEqual(expected)

		// Acked before the scheduler pauses the run: it already reads paused, with no next page.
		await executeSql(
			harness.testDb,
			`update alert_incidents set acknowledged_at = now() where id = '00000000-0000-4000-8000-0000000000b1'`,
		)
		const pausing = await harness.request("GET", `/v2/alerts/incidents/${withRun.id}`, key.secret)
		expect(pausing.body.escalation).toMatchObject({ status: "acknowledged", next_step_at: null })

		// Paused while acknowledged: no next page time.
		await executeSql(
			harness.testDb,
			`update alert_escalation_runs set status = 'acknowledged' where id = '00000000-0000-4000-8000-0000000000c2'`,
		)
		const paused = await harness.request("GET", `/v2/alerts/incidents/${withRun.id}`, key.secret)
		expect(paused.body.escalation).toMatchObject({ status: "acknowledged", next_step_at: null })

		await harness.dispose()
	})

	/** Open incidents on the org's first rule, one per id. */
	const insertOpenIncidents = (
		harness: ReturnType<typeof makeHarness>,
		org: string,
		ids: ReadonlyArray<string>,
	) =>
		executeSql(
			harness.testDb,
			`insert into alert_incidents (
				id, org_id, rule_id, incident_key, rule_name, group_key, signal_type, severity, status,
				comparator, threshold, first_triggered_at, last_triggered_at, resolved_at, dedupe_key,
				created_at, updated_at
			)
			select v.id, rules.org_id, rules.id, v.id, 'Checkout error rate', v.id, 'error_rate',
				'critical', 'open', 'gt', 0.05, now(), now(), null, v.id, now(), now()
			from (values ${Arr.join(
				Arr.map(ids, (id) => `('${id}')`),
				", ",
			)}) as v(id)
			cross join lateral (
				select id, org_id from alert_rules where org_id = '${org}' limit 1
			) as rules`,
		)

	it("names who the next escalation step would page, and nobody once the incident is acknowledged", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		await createWebhookAndRule(harness, key.secret)
		const incidentId = "00000000-0000-4000-8000-0000000000f1"
		await insertOpenIncidents(harness, "org_alerts_e2e", [incidentId])
		const steps = JSON.stringify([
			{ targets: [{ type: "user", userId: "user_first" }], waitMinutes: 5 },
			{
				targets: [
					{ type: "user", userId: "user_next" },
					{ type: "destination", destinationId: "00000000-0000-4000-8000-0000000000d1" },
					{ type: "user", userId: "user_next" },
				],
				waitMinutes: 5,
			},
		])
		await executeSql(
			harness.testDb,
			`insert into alert_escalation_runs (
				id, org_id, incident_id, chain_id, chain_name, severity, steps_json, repeat_count,
				step_index, pass_index, next_step_at, status, payload_json, steps_sent, created_at, updated_at
			) values ('00000000-0000-4000-8000-0000000000f2', 'org_alerts_e2e', '${incidentId}',
				'00000000-0000-4000-8000-0000000000e2', 'Checkout on-call', 'critical', '${steps}'::jsonb, 0,
				1, 0, now() + interval '5 minutes', 'active', '{}'::jsonb, 1, now(), now())`,
		)

		const list = await harness.request("GET", "/v2/alerts/incidents?status=open", key.secret)
		expect(list.body.data[0].escalation.next_step_people).toEqual([{ user_id: "user_next", name: null }])
		const retrieved = await harness.request(
			"GET",
			`/v2/alerts/incidents/${list.body.data[0].id}`,
			key.secret,
		)
		expect(retrieved.body.escalation).toMatchObject({
			step: 2,
			next_step_people: [{ user_id: "user_next", name: null }],
		})

		const acked = await harness.request(
			"POST",
			`/v2/alerts/incidents/${list.body.data[0].id}/acknowledge`,
			key.secret,
		)
		expect(acked.body.escalation).toMatchObject({ next_step_at: null, next_step_people: [] })

		await harness.dispose()
	})

	it("names the next step's people from the directory, once per distinct step, and reads it only when a step pages someone", async () => {
		const directoryReads = { count: 0 }
		const harness = makeHarness(undefined, undefined, undefined, {
			listMembers: () =>
				Effect.sync(() => {
					directoryReads.count += 1
					return [
						{ userId: "user_next", email: "priya@acme.test", name: "Priya Shah", imageUrl: null },
					]
				}),
			listOrganizationsOf: () => Effect.succeed([]),
			listMemberActivity: () => Effect.succeed([]),
			resolveMembers: () => Effect.succeed([]),
		})
		const key = await harness.bootstrapKey(["alerts:write"])
		await createWebhookAndRule(harness, key.secret)
		const first = "00000000-0000-4000-8000-000000000d01"
		const second = "00000000-0000-4000-8000-000000000d02"
		const quiet = "00000000-0000-4000-8000-000000000d03"
		await insertOpenIncidents(harness, "org_alerts_e2e", [first, second, quiet])
		// Someone who has left the organization is still named on the step; the directory no longer lists them.
		const paging = JSON.stringify([
			{
				targets: [
					{ type: "user", userId: "user_next" },
					{ type: "user", userId: "user_gone" },
				],
				waitMinutes: 5,
			},
		])
		const notifying = JSON.stringify([
			{
				targets: [{ type: "destination", destinationId: "00000000-0000-4000-8000-0000000000d1" }],
				waitMinutes: 5,
			},
		])
		const run = (id: string, incidentId: string, steps: string) =>
			`('${id}', 'org_alerts_e2e', '${incidentId}', '00000000-0000-4000-8000-0000000000e2',
				'Checkout on-call', 'critical', '${steps}'::jsonb, 0, 0, 0, now() + interval '5 minutes',
				'active', '{}'::jsonb, 0, now(), now())`
		await executeSql(
			harness.testDb,
			`insert into alert_escalation_runs (
				id, org_id, incident_id, chain_id, chain_name, severity, steps_json, repeat_count,
				step_index, pass_index, next_step_at, status, payload_json, steps_sent, created_at, updated_at
			) values ${run("00000000-0000-4000-8000-000000000e01", quiet, notifying)}`,
		)

		const onlyNotifying = await harness.request("GET", "/v2/alerts/incidents?status=open", key.secret)
		expect(onlyNotifying.status).toBe(200)
		expect(directoryReads.count).toBe(0)

		await executeSql(
			harness.testDb,
			`insert into alert_escalation_runs (
				id, org_id, incident_id, chain_id, chain_name, severity, steps_json, repeat_count,
				step_index, pass_index, next_step_at, status, payload_json, steps_sent, created_at, updated_at
			) values ${run("00000000-0000-4000-8000-000000000e02", first, paging)},
				${run("00000000-0000-4000-8000-000000000e03", second, paging)}`,
		)
		const list = await harness.request("GET", "/v2/alerts/incidents?status=open", key.secret)
		type Person = { readonly user_id: string; readonly name: string | null }
		type Listed = {
			readonly dedupe_key: string
			readonly escalation: { readonly next_step_people: ReadonlyArray<Person> }
		}
		const peopleOf = (dedupeKey: string): ReadonlyArray<Person> | null =>
			Arr.findFirst(list.body.data, (incident: Listed) => incident.dedupe_key === dedupeKey).pipe(
				Option.map((incident: Listed) => incident.escalation.next_step_people),
				Option.getOrNull,
			)
		const priya = [{ user_id: "user_next", name: "Priya Shah" }]
		expect([peopleOf(first), peopleOf(second), peopleOf(quiet)]).toEqual([priya, priya, []])
		expect(directoryReads.count).toBe(1)

		await harness.dispose()
	})

	it("serves an older iOS build the acknowledgement source it can decode", async () => {
		const harness = makeHarness()
		const session = await harness.bootstrapSession()
		await createWebhookAndRule(harness, session)
		await insertOpenIncidents(harness, "default", ["00000000-0000-4000-8000-000000000f01"])
		const list = await harness.request("GET", "/v2/alerts/incidents?status=open", session)
		const openId: string = list.body.data[0]?.id ?? ""
		await harness.request("POST", `/v2/alerts/incidents/${openId}/acknowledge`, session, undefined, {
			"x-maple-client": "ios",
		})
		const olderBuild = { "user-agent": "Maple/7 CFNetwork/3860.100.1 Darwin/25.0.0" }

		await executeSql(
			harness.testDb,
			`insert into alert_escalation_runs (
				id, org_id, incident_id, chain_id, chain_name, severity, steps_json, repeat_count,
				step_index, pass_index, next_step_at, status, payload_json, steps_sent, created_at, updated_at
			) values ('00000000-0000-4000-8000-000000000f02', 'default', '00000000-0000-4000-8000-000000000f01',
				'00000000-0000-4000-8000-0000000000e2', 'Checkout on-call', 'critical', '[]'::jsonb, 0,
				0, 0, now(), 'acknowledged', '{}'::jsonb, 1, now(), now())`,
		)

		const toOlderBuild = await harness.request(
			"GET",
			`/v2/alerts/incidents/${openId}`,
			session,
			undefined,
			olderBuild,
		)
		expect(toOlderBuild.body.acknowledged_via).toBe("api")
		// Its decoder refuses a key it does not know, so the escalation block is the one it shipped with.
		expect(toOlderBuild.body.escalation).toMatchObject({ status: "acknowledged" })
		expect(toOlderBuild.body.escalation).not.toHaveProperty("next_step_people")
		const listed = await harness.request(
			"GET",
			"/v2/alerts/incidents?status=open",
			session,
			undefined,
			olderBuild,
		)
		expect(listed.body.data[0].acknowledged_via).toBe("api")

		const toThisBuild = await harness.request(
			"GET",
			`/v2/alerts/incidents/${openId}`,
			session,
			undefined,
			{
				...olderBuild,
				"x-maple-client": "ios",
			},
		)
		expect(toThisBuild.body.acknowledged_via).toBe("mobile")
		expect(toThisBuild.body.escalation.next_step_people).toEqual([])
		const toBrowser = await harness.request("GET", `/v2/alerts/incidents/${openId}`, session)
		expect(toBrowser.body.acknowledged_via).toBe("mobile")

		await harness.dispose()
	})

	it("lists what is paging the caller for a widget, and acknowledges within the widget's own scope", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const reader = await harness.bootstrapKey(["widget_summary:read"])
		const writer = await harness.bootstrapKey(["widget_summary:write"])
		const cannotRespond = await harness.bootstrapKey(["widget_summary:write"], ["telemetry:read"])
		await createWebhookAndRule(harness, key.secret)
		const waiting = "00000000-0000-4000-8000-000000001a01"
		const answered = "00000000-0000-4000-8000-000000001a02"
		const notMine = "00000000-0000-4000-8000-000000001a03"
		await insertOpenIncidents(harness, "org_alerts_e2e", [waiting, answered, notMine])
		await executeSql(
			harness.testDb,
			`update alert_incidents set last_observed_value = 0.091 where org_id = 'org_alerts_e2e'`,
		)
		await executeSql(
			harness.testDb,
			`update alert_incidents set acknowledged_at = now(), acknowledged_by_user_id = 'user_dana',
				acknowledged_by_name = 'Dana Kim', acknowledged_via = 'slack', last_triggered_at = now() + interval '1 minute'
				where id = '${answered}'`,
		)
		await executeSql(
			harness.testDb,
			`insert into alert_member_notifications (
				id, org_id, incident_id, run_id, user_id, channel, status, scheduled_at, payload_json,
				dedupe_key, created_at, updated_at
			) values
				('wp-1', 'org_alerts_e2e', '${waiting}', 'run-1', 'user_alerts_e2e', 'push', 'sent', now(), '{}'::jsonb, 'wp-1', now(), now()),
				('wp-2', 'org_alerts_e2e', '${answered}', 'run-2', 'user_alerts_e2e', 'email', 'sent', now(), '{}'::jsonb, 'wp-2', now(), now()),
				('wp-3', 'org_alerts_e2e', '${notMine}', 'run-3', 'user_someone_else', 'email', 'sent', now(), '{}'::jsonb, 'wp-3', now(), now())`,
		)
		await executeSql(
			harness.testDb,
			`insert into alert_escalation_runs (
				id, org_id, incident_id, chain_id, chain_name, severity, steps_json, repeat_count,
				step_index, pass_index, next_step_at, status, payload_json, steps_sent, created_at, updated_at
			) values ('00000000-0000-4000-8000-000000001b01', 'org_alerts_e2e', '${waiting}',
				'00000000-0000-4000-8000-0000000000e2', 'Checkout on-call', 'critical',
				'[{"targets":[{"type":"user","userId":"user_first"}],"waitMinutes":5},{"targets":[{"type":"user","userId":"user_next"},{"type":"user","userId":"user_other"}],"waitMinutes":5}]'::jsonb,
				0, 1, 0, now() + interval '4 minutes', 'active', '{}'::jsonb, 1, now(), now())`,
		)
		const call = (method: string, path: string, token: string) => harness.request(method, path, token)

		const listed = await call("GET", "/v2/widget_summary/pages", reader.secret)
		expect(listed.status).toBe(200)
		expect(listed.body).toMatchObject({
			object: "widget_pages",
			organization_id: "org_alerts_e2e",
			has_more: false,
		})
		// What waits on an answer leads, though the answered one triggered more recently.
		expect(listed.body.data).toMatchObject([
			{
				rule_name: "Checkout error rate",
				severity: "critical",
				value: "9.1%",
				threshold: "> 5%",
				acknowledged_by: null,
				acknowledged_by_you: false,
				next_page_at: expect.any(String),
				next_page_people: "a teammate +1",
			},
			{
				acknowledged_by: "Dana Kim",
				acknowledged_by_you: false,
				next_page_at: null,
				next_page_people: null,
			},
		])
		const waitingId: string = listed.body.data[0].incident_id
		expect(waitingId).toMatch(/^inc_/)

		// Reading is not answering, and a role that cannot respond to incidents cannot from a widget either.
		const path = `/v2/widget_summary/pages/${waitingId}/acknowledge`
		expect((await call("POST", path, reader.secret)).status).toBe(403)
		expect((await call("POST", path, cannotRespond.secret)).status).toBe(403)

		const acknowledged = await call("POST", path, writer.secret)
		expect(acknowledged.status).toBe(200)
		expect(acknowledged.body).toMatchObject({
			incident_id: waitingId,
			acknowledged_by_you: true,
			next_page_at: null,
			next_page_people: null,
		})
		const incident = await call("GET", `/v2/alerts/incidents/${waitingId}`, key.secret)
		expect(incident.body).toMatchObject({
			acknowledged_via: "mobile",
			acknowledged_by: { user_id: "user_alerts_e2e" },
		})
		const widgetAudit = Arr.filter(
			await harness.auditEntries(),
			(entry) => entry.action === "alert_incident.acknowledged",
		)
		expect(widgetAudit).toHaveLength(1)
		expect(widgetAudit[0]?.resourceId).toBe(waitingId)

		// A widget answers its owner's pages only: an incident that paged someone else is not there.
		const notMineId = encodePublicId("inc", notMine)
		expect(
			(await call("POST", `/v2/widget_summary/pages/${notMineId}/acknowledge`, writer.secret)).status,
		).toBe(404)
		expect(
			(await call("GET", `/v2/alerts/incidents/${notMineId}`, key.secret)).body.acknowledged_at,
		).toBeNull()

		// The widget's scope is a fence: it reaches nothing else about alerts.
		expect((await call("GET", "/v2/alerts/incidents", writer.secret)).status).toBe(403)
		expect((await call("POST", `/v2/alerts/incidents/${waitingId}/resolve`, writer.secret)).status).toBe(
			403,
		)

		await harness.dispose()
	})

	it("keeps an unanswered page on the widget however many answered incidents triggered since", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const reader = await harness.bootstrapKey(["widget_summary:read"])
		await createWebhookAndRule(harness, key.secret)
		const waiting = "00000000-0000-4000-8000-000000002a00"
		const answered = Arr.makeBy(11, (n) => `00000000-0000-4000-8000-000000002b${10 + n}`)
		await insertOpenIncidents(harness, "org_alerts_e2e", [waiting, ...answered])
		await executeSql(
			harness.testDb,
			`update alert_incidents set acknowledged_at = now(), acknowledged_by_user_id = 'user_dana',
				acknowledged_by_name = 'Dana Kim', acknowledged_via = 'slack', last_triggered_at = now() + interval '1 minute'
				where id <> '${waiting}' and org_id = 'org_alerts_e2e'`,
		)
		await executeSql(
			harness.testDb,
			`insert into alert_member_notifications (
				id, org_id, incident_id, run_id, user_id, channel, status, scheduled_at, payload_json,
				dedupe_key, created_at, updated_at
			)
			select 'wp-' || id, org_id, id, 'run-' || id, 'user_alerts_e2e', 'push', 'sent', now(), '{}'::jsonb,
				'wp-' || id, now(), now()
			from alert_incidents where org_id = 'org_alerts_e2e'`,
		)

		const listed = await harness.request("GET", "/v2/widget_summary/pages", reader.secret)
		expect(listed.status).toBe(200)
		// Only answered incidents were left out, so the count of unanswered ones is exact.
		expect(listed.body.has_more).toBe(false)
		expect(listed.body.data).toHaveLength(10)
		expect(listed.body.data[0]).toMatchObject({
			incident_id: encodePublicId("inc", waiting),
			acknowledged_by: null,
		})

		// With more unanswered than a widget lists, the count becomes a floor.
		await executeSql(
			harness.testDb,
			`update alert_incidents set acknowledged_at = null, acknowledged_by_user_id = null,
				acknowledged_by_name = null, acknowledged_via = null where org_id = 'org_alerts_e2e'`,
		)
		const crowded = await harness.request("GET", "/v2/widget_summary/pages", reader.secret)
		expect(crowded.body.has_more).toBe(true)
		expect(crowded.body.data).toHaveLength(10)

		await harness.dispose()
	})

	it("lists the incidents that paged the caller", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:read", "alerts:write"])
		await createWebhookAndRule(harness, key.secret)
		const mine = "00000000-0000-4000-8000-000000000a01"
		const theirs = "00000000-0000-4000-8000-000000000a02"
		const nobody = "00000000-0000-4000-8000-000000000a03"
		await insertOpenIncidents(harness, "org_alerts_e2e", [mine, theirs, nobody])
		// Two channels for the caller on one incident, someone else's page on another, and on the
		// third a page to the caller that was skipped and one that never got through.
		await executeSql(
			harness.testDb,
			`insert into alert_member_notifications (
				id, org_id, incident_id, run_id, user_id, channel, status, scheduled_at, payload_json,
				dedupe_key, created_at, updated_at
			) values
				('page-1', 'org_alerts_e2e', '${mine}', 'run-1', 'user_alerts_e2e', 'email', 'sent', now(), '{}'::jsonb, 'page-1', now(), now()),
				('page-2', 'org_alerts_e2e', '${mine}', 'run-1', 'user_alerts_e2e', 'push', 'sent', now(), '{}'::jsonb, 'page-2', now(), now()),
				('page-3', 'org_alerts_e2e', '${theirs}', 'run-2', 'user_someone_else', 'email', 'sent', now(), '{}'::jsonb, 'page-3', now(), now()),
				('page-4', 'org_alerts_e2e', '${nobody}', 'run-3', 'user_alerts_e2e', 'email', 'skipped', now(), '{}'::jsonb, 'page-4', now(), now()),
				('page-5', 'org_alerts_e2e', '${nobody}', 'run-3', 'user_alerts_e2e', 'push', 'failed', now(), '{}'::jsonb, 'page-5', now(), now())`,
		)

		const all = await harness.request("GET", "/v2/alerts/incidents?status=open", key.secret)
		expect(all.body.data).toHaveLength(3)
		const paged = await harness.request("GET", "/v2/alerts/incidents?status=open&paged=me", key.secret)
		expect(paged.status).toBe(200)
		expect(Arr.map(decodeIncidents(paged.body).data, (incident) => incident.dedupe_key)).toEqual([mine])

		const malformed = await harness.request("GET", "/v2/alerts/incidents?paged=everyone", key.secret)
		expect(malformed.status).toBe(400)

		await harness.dispose()
	})

	it("lets only a role that responds to incidents resolve one", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		// Reads everything and manages nothing, as the analyst preset does.
		const reader = await harness.bootstrapKey(["alerts:write"], ["telemetry:read"])
		const responder = await harness.bootstrapKey(
			["alerts:write"],
			["telemetry:read", "incidents:respond"],
		)
		await createWebhookAndRule(harness, key.secret)
		await insertOpenIncidents(harness, "org_alerts_e2e", ["00000000-0000-4000-8000-000000000b01"])
		const list = await harness.request("GET", "/v2/alerts/incidents?status=open", key.secret)
		const openId: string = list.body.data[0]?.id ?? ""

		const refused = await harness.request("POST", `/v2/alerts/incidents/${openId}/resolve`, reader.secret)
		expect(refused.status).toBe(403)
		const stillOpen = await harness.request("GET", `/v2/alerts/incidents/${openId}`, key.secret)
		expect(stillOpen.body.status).toBe("open")

		const resolved = await harness.request(
			"POST",
			`/v2/alerts/incidents/${openId}/resolve`,
			responder.secret,
		)
		expect(resolved.status).toBe(200)
		expect(resolved.body.status).toBe("resolved")
		const resolvedAudit = Arr.filter(
			await harness.auditEntries(),
			(entry) => entry.action === "alert_incident.resolved",
		)
		expect(resolvedAudit).toHaveLength(1)
		expect(resolvedAudit[0]?.resourceId).toBe(openId)

		await harness.dispose()
	})

	it("records an acknowledgement from the mobile app as mobile, and a plain session as web", async () => {
		const harness = makeHarness()
		const session = await harness.bootstrapSession()
		await createWebhookAndRule(harness, session)
		await insertOpenIncidents(harness, "default", ["00000000-0000-4000-8000-000000000c01"])
		const list = await harness.request("GET", "/v2/alerts/incidents?status=open", session)
		const openId: string = list.body.data[0]?.id ?? ""

		const fromPhone = await harness.request(
			"POST",
			`/v2/alerts/incidents/${openId}/acknowledge`,
			session,
			undefined,
			{ "x-maple-client": "ios" },
		)
		expect(fromPhone.status).toBe(200)
		expect(fromPhone.body.acknowledged_via).toBe("mobile")

		await harness.request("POST", `/v2/alerts/incidents/${openId}/unacknowledge`, session)
		const fromBrowser = await harness.request(
			"POST",
			`/v2/alerts/incidents/${openId}/acknowledge`,
			session,
		)
		expect(fromBrowser.body.acknowledged_via).toBe("web")

		const events = await harness.request("GET", `/v2/alerts/incidents/${openId}/events`, session)
		expect(Arr.map(decodeIncidentEvents(events.body).data, (event) => event.source)).toEqual([
			"mobile",
			"web",
			"web",
		])

		await harness.dispose()
	})

	it("enforces the alerts scope family and rejects malformed ids", async () => {
		const harness = makeHarness()
		const readOnly = await harness.bootstrapKey(["alerts:read"])

		const list = await harness.request("GET", "/v2/alerts/rules", readOnly.secret)
		expect(list.status).toBe(200)

		const create = await harness.request("POST", "/v2/alerts/rules", readOnly.secret, {
			name: "Denied",
			severity: "warning",
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.5,
			window_minutes: 5,
			destination_ids: [],
		})
		expect(create.status).toBe(403)
		expect(create.body.error).toMatchObject({ type: "permission_error", code: "insufficient_scope" })

		// The /v2/alerts/* namespace is one scope family: alerts:read spans all three groups...
		const destinations = await harness.request("GET", "/v2/alerts/destinations", readOnly.secret)
		expect(destinations.status).toBe(200)

		// ...but another family's scope grants nothing here.
		const foreign = await harness.bootstrapKey(["dashboards:read"])
		const denied = await harness.request("GET", "/v2/alerts/destinations", foreign.secret)
		expect(denied.status).toBe(403)
		expect(denied.body.error).toMatchObject({ type: "permission_error", code: "insufficient_scope" })

		const malformed = await harness.request("GET", "/v2/alerts/rules/dash_notARuleId", readOnly.secret)
		expect(malformed.status).toBe(400)
		expect(malformed.body.error).toMatchObject({ type: "invalid_request_error" })

		await harness.dispose()
	})

	const createWebhook = (harness: ReturnType<typeof makeHarness>, token: string, name: string) =>
		harness.request("POST", "/v2/alerts/destinations", token, {
			type: "webhook",
			name,
			url: `https://example.com/hooks/${name}`,
		})

	it("runs escalation chain CRUD and refuses to delete a chain a rule tier names", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const primary = await createWebhook(harness, key.secret, "primary")
		const secondary = await createWebhook(harness, key.secret, "secondary")
		const steps = [
			{ targets: [{ type: "destination", destination_id: primary.body.id }], wait_minutes: 10 },
			{ targets: [{ type: "destination", destination_id: secondary.body.id }], wait_minutes: 15 },
		]

		const created = await harness.request("POST", "/v2/alerts/escalation_chains", key.secret, {
			name: "Checkout on-call",
			steps,
			repeat_count: 1,
		})
		expect(created.status, JSON.stringify(created.body)).toBe(200)
		expect(created.body).toMatchObject({
			object: "escalation_chain",
			name: "Checkout on-call",
			description: null,
			steps,
			repeat_count: 1,
			rule_ids: [],
		})
		expect(created.body.id).toMatch(/^esc_/)
		const chainId: string = created.body.id

		const listed = await harness.request("GET", "/v2/alerts/escalation_chains", key.secret)
		expect(listed.status).toBe(200)
		expect(listed.body).toMatchObject({ object: "list", has_more: false })
		expect(listed.body.data.map((chain: { id: string }) => chain.id)).toEqual([chainId])

		const rule = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Checkout errors",
			signal_type: "error_rate",
			comparator: "gt",
			window_minutes: 5,
			thresholds: [
				{
					severity: "critical",
					value: 0.05,
					destination_ids: [primary.body.id],
					escalation_chain_id: chainId,
				},
			],
		})
		expect(rule.status, JSON.stringify(rule.body)).toBe(200)
		expect(rule.body.thresholds[0].escalation_chain_id).toBe(chainId)

		// A PATCH that leaves the tiers alone keeps the chain on them.
		const toggled = await harness.request("PATCH", `/v2/alerts/rules/${rule.body.id}`, key.secret, {
			enabled: false,
		})
		expect(toggled.status).toBe(200)
		expect(toggled.body.thresholds[0].escalation_chain_id).toBe(chainId)

		const fetched = await harness.request("GET", `/v2/alerts/escalation_chains/${chainId}`, key.secret)
		expect(fetched.status).toBe(200)
		expect(fetched.body.rule_ids).toEqual([rule.body.id])

		const renamed = await harness.request(
			"PATCH",
			`/v2/alerts/escalation_chains/${chainId}`,
			key.secret,
			{
				name: "Checkout paging",
				repeat_count: 0,
				steps: [steps[1]],
			},
		)
		expect(renamed.status, JSON.stringify(renamed.body)).toBe(200)
		expect(renamed.body).toMatchObject({ name: "Checkout paging", repeat_count: 0, steps: [steps[1]] })

		const inUse = await harness.request("DELETE", `/v2/alerts/escalation_chains/${chainId}`, key.secret)
		expect(inUse.status).toBe(409)
		expect(inUse.body.error.code).toBe("escalation_chain_in_use")

		// A client that predates chains edits the tiers without the field: the chain stays.
		const retuned = await harness.request("PATCH", `/v2/alerts/rules/${rule.body.id}`, key.secret, {
			thresholds: [{ severity: "critical", value: 0.06, destination_ids: [primary.body.id] }],
		})
		expect(retuned.status, JSON.stringify(retuned.body)).toBe(200)
		expect(retuned.body.thresholds[0]).toMatchObject({ value: 0.06, escalation_chain_id: chainId })

		const detached = await harness.request("PATCH", `/v2/alerts/rules/${rule.body.id}`, key.secret, {
			thresholds: [
				{
					severity: "critical",
					value: 0.05,
					destination_ids: [primary.body.id],
					escalation_chain_id: null,
				},
			],
		})
		expect(detached.status).toBe(200)
		expect(detached.body.thresholds[0].escalation_chain_id).toBeNull()

		const deleted = await harness.request("DELETE", `/v2/alerts/escalation_chains/${chainId}`, key.secret)
		expect(deleted.status, JSON.stringify(deleted.body)).toBe(200)
		expect(deleted.body).toEqual({ id: chainId, object: "escalation_chain", deleted: true })

		const gone = await harness.request("GET", `/v2/alerts/escalation_chains/${chainId}`, key.secret)
		expect(gone.status).toBe(404)
		expect(gone.body.error.code).toBe("escalation_chain_not_found")

		await harness.dispose()
	})

	it("rejects escalation chains with unknown destinations or bad steps, and rules naming an unknown chain", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const primary = await createWebhook(harness, key.secret, "primary")
		const post = (body: unknown) =>
			harness.request("POST", "/v2/alerts/escalation_chains", key.secret, body)
		const step = (destinationId: string, waitMinutes = 10) => ({
			targets: [{ type: "destination", destination_id: destinationId }],
			wait_minutes: waitMinutes,
		})

		const unknownDestination = await post({
			name: "Ghost",
			steps: [step(encodePublicId("dest", "0b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80"))],
		})
		const noSteps = await post({ name: "Empty", steps: [] })
		const noWait = await post({ name: "Instant", steps: [step(primary.body.id, 0)] })
		const tooManyRepeats = await post({ name: "Loop", steps: [step(primary.body.id)], repeat_count: 6 })
		for (const response of [unknownDestination, noSteps, noWait, tooManyRepeats]) {
			expect(response.status, JSON.stringify(response.body)).toBe(400)
			expect(response.body.error.type).toBe("invalid_request_error")
		}

		const unknownChain = encodePublicId("esc", "0b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80")
		const missing = await harness.request(
			"PATCH",
			`/v2/alerts/escalation_chains/${unknownChain}`,
			key.secret,
			{
				name: "Nope",
			},
		)
		expect(missing.status).toBe(404)

		const rule = await harness.request("POST", "/v2/alerts/rules", key.secret, {
			name: "Unknown chain",
			signal_type: "error_rate",
			comparator: "gt",
			window_minutes: 5,
			thresholds: [
				{
					severity: "critical",
					value: 0.05,
					destination_ids: [primary.body.id],
					escalation_chain_id: unknownChain,
				},
			],
		})
		expect(rule.status).toBe(400)
		expect(rule.body.error.type).toBe("invalid_request_error")

		const readOnly = await harness.bootstrapKey(["alerts:read"])
		const denied = await harness.request("POST", "/v2/alerts/escalation_chains", readOnly.secret, {
			name: "Denied",
			steps: [step(primary.body.id)],
		})
		expect(denied.status).toBe(403)

		await harness.dispose()
	})

	// Weekly Monday 09:00 Berlin from Monday 2029-12-31: Ana, then Ben, then Chen.
	const weeklySchedule = {
		name: "Checkout primary",
		time_zone: "Europe/Berlin",
		layers: [
			{
				name: "Primary",
				participants: ["user_ana", "user_ben", "user_chen"],
				rotation: { kind: "weekly", handoff_weekday: "mon", handoff_time: "09:00" },
				starts_at: "2029-12-31T08:00:00.000Z",
			},
		],
	}

	it("makes, replaces and turns off a schedule's calendar link", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const readOnly = await harness.bootstrapKey(["alerts:read"])
		const created = await harness.request(
			"POST",
			"/v2/alerts/oncall_schedules",
			key.secret,
			weeklySchedule,
		)
		expect(created.body.calendar_feed_created_at).toBeNull()
		const base = `/v2/alerts/oncall_schedules/${created.body.id}`

		const refused = await harness.request("POST", `${base}/calendar_feed`, readOnly.secret)
		expect(refused.status).toBe(403)

		const feed = await harness.request("POST", `${base}/calendar_feed`, key.secret)
		expect(feed.status, JSON.stringify(feed.body)).toBe(200)
		expect(feed.body).toMatchObject({ object: "oncall_calendar_feed", schedule_id: created.body.id })
		expect(feed.body.url).toMatch(/\/calendar\/oncall\/mcal_[A-Za-z0-9_-]{43}\.ics$/)
		const read = await harness.request("GET", base, readOnly.secret)
		// The schedule says the feed is on and since when, never the link.
		expect(read.body.calendar_feed_created_at).toBe(feed.body.created_at)
		expect(JSON.stringify(read.body)).not.toContain("mcal_")

		// A second create is refused, so a link calendars use is not ended by accident.
		const again = await harness.request("POST", `${base}/calendar_feed`, key.secret)
		expect([again.status, again.body.error.code]).toEqual([409, "oncall_calendar_feed_exists"])
		const replaced = await harness.request("POST", `${base}/calendar_feed?replace=true`, key.secret)
		expect(replaced.body.url).not.toBe(feed.body.url)

		const off = await harness.request("DELETE", `${base}/calendar_feed`, key.secret)
		expect(off.body).toEqual({
			object: "oncall_calendar_feed",
			schedule_id: created.body.id,
			deleted: true,
		})
		expect((await harness.request("GET", base, key.secret)).body.calendar_feed_created_at).toBeNull()

		const missing = await harness.request(
			"POST",
			"/v2/alerts/oncall_schedules/onc_tC4d9V79DCDzgbGKhAnff9/calendar_feed",
			key.secret,
		)
		expect(missing.status).toBe(404)

		await harness.dispose()
	})

	it("answers who is on call everywhere and when the caller is, for the app and for a widget", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const widget = await harness.bootstrapKey(["widget_summary:read"])
		const rotation = { kind: "weekly", handoff_weekday: "mon", handoff_time: "09:00" }
		// Already rotating: the caller and one teammate, a week each.
		const covered = await harness.request("POST", "/v2/alerts/oncall_schedules", key.secret, {
			name: "Checkout primary",
			time_zone: "Europe/Berlin",
			layers: [
				{
					name: "Primary",
					participants: ["user_alerts_e2e", "user_ben"],
					rotation,
					starts_at: "2026-01-05T08:00:00.000Z",
				},
			],
		})
		expect(covered.status, JSON.stringify(covered.body)).toBe(200)
		// Starts years from now: nobody is on call and the whole window is a gap.
		const empty = await harness.request("POST", "/v2/alerts/oncall_schedules", key.secret, {
			name: "Data pipeline",
			time_zone: "UTC",
			layers: [
				{ name: "A", participants: ["user_chen"], rotation, starts_at: "2099-01-05T08:00:00.000Z" },
				{ name: "B", participants: ["user_ana"], rotation, starts_at: "2099-01-05T08:00:00.000Z" },
			],
		})
		expect(empty.status, JSON.stringify(empty.body)).toBe(200)

		// One person, turn after turn: a stretch with no handoff in it.
		const solo = await harness.request("POST", "/v2/alerts/oncall_schedules", key.secret, {
			name: "Solo",
			time_zone: "UTC",
			layers: [
				{ name: "Only", participants: ["user_dee"], rotation, starts_at: "2026-01-05T08:00:00.000Z" },
			],
		})
		expect(solo.status, JSON.stringify(solo.body)).toBe(200)

		const overview = await harness.request("GET", "/v2/alerts/oncall_overview", key.secret)
		expect(overview.status, JSON.stringify(overview.body)).toBe(200)
		expect(overview.body).toMatchObject({
			object: "oncall_overview",
			organization_id: "org_alerts_e2e",
			user_id: "user_alerts_e2e",
		})
		const [checkout, pipeline, alone] = overview.body.schedules
		expect(checkout).toMatchObject({
			id: covered.body.id,
			name: "Checkout primary",
			rotation_summary: "Weekly, hands off Mon 09:00",
			coverage_gaps: [],
		})
		// Two people a week each: whoever has it now hands off to the other, when the shift ends.
		const pair = ["user_alerts_e2e", "user_ben"]
		expect(pair).toContain(checkout.on_call_now.user_id)
		expect(Arr.filter(pair, (id) => id !== checkout.on_call_now.user_id)).toEqual([checkout.next.user_id])
		expect(checkout.next.starts_at).toBe(checkout.on_call_now.ends_at)
		// The stretch that is running keeps its real start, a handoff on the hour some time ago,
		// not the millisecond of the read that a render clipped to "now" would report.
		expect(checkout.on_call_now.starts_at).toMatch(/:00:00\.000Z$/)
		expect(Date.parse(checkout.on_call_now.starts_at)).toBeLessThan(
			Date.parse(overview.body.generated_at),
		)
		expect(checkout.shifts[0].starts_at).toBe(checkout.on_call_now.starts_at)
		// The window is 14 days, and its last shift is cut where the window ends.
		expect(checkout.shifts.length).toBeGreaterThanOrEqual(2)
		expect(checkout.shifts.at(-1).ends_at).toBe(overview.body.schedule_window_ends_at)
		expect(pipeline).toMatchObject({
			name: "Data pipeline",
			rotation_summary: "2 layers",
			on_call_now: null,
			next: null,
			shifts: [],
		})
		expect(pipeline.coverage_gaps).toHaveLength(1)
		// Nobody takes over from someone who is the whole rotation: no next shift, no gap, and the
		// ends that the windows cut say so instead of reading as handoffs.
		expect(alone).toMatchObject({ name: "Solo", next: null, coverage_gaps: [] })
		expect(alone.on_call_now).toMatchObject({ user_id: "user_dee", continues: true })
		expect(alone.shifts).toHaveLength(1)
		expect(alone.shifts[0]).toMatchObject({
			user_id: "user_dee",
			continues: true,
			ends_at: overview.body.schedule_window_ends_at,
		})
		// A real handoff is not marked.
		expect(checkout.on_call_now.continues).toBe(false)
		// The caller's own weeks over two months, on the one schedule they are in, in order.
		const mine: ReadonlyArray<{ schedule_name: string; starts_at: string }> = overview.body.my_shifts
		expect(mine.length).toBeGreaterThanOrEqual(4)
		expect(Arr.dedupe(Arr.map(mine, (shift) => shift.schedule_name))).toEqual(["Checkout primary"])
		expect(Arr.map(mine, (shift) => shift.starts_at)).toEqual(
			Arr.sort(
				Arr.map(mine, (shift) => shift.starts_at),
				Order.String,
			),
		)

		// An override that holds now is said to be one, and hands back to the rotation when it ends.
		const coverUntil = DateTime.formatIso(
			DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds + 2 * 60 * 60_000),
		)
		const cover = await harness.request(
			"POST",
			`/v2/alerts/oncall_schedules/${solo.body.id}/overrides`,
			key.secret,
			{
				user_id: "user_chen",
				starts_at: DateTime.formatIso(
					DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds - 60_000),
				),
				ends_at: coverUntil,
			},
		)
		expect(cover.status, JSON.stringify(cover.body)).toBe(200)
		const covering = await harness.request("GET", "/v2/alerts/oncall_overview", key.secret)
		expect(covering.body.schedules[2]).toMatchObject({
			name: "Solo",
			on_call_now: { user_id: "user_chen", is_override: true, continues: false, ends_at: coverUntil },
			next: { user_id: "user_dee", is_override: false, starts_at: coverUntil },
		})

		// A widget's credential reads the same document under its own scope, and nothing beside it.
		const fromWidget = await harness.request("GET", "/v2/widget_summary/oncall", widget.secret)
		expect(fromWidget.status).toBe(200)
		const held = (body: unknown) =>
			Arr.map(
				decodeOncallSchedules(body).schedules,
				// Who and since when: an end cut by a window moves with the clock between two reads.
				(schedule) => [
					schedule.id,
					schedule.on_call_now?.user_id ?? null,
					schedule.on_call_now?.starts_at ?? null,
					schedule.next?.user_id ?? null,
					schedule.next?.starts_at ?? null,
				],
			)
		expect(held(fromWidget.body)).toEqual(held(covering.body))
		expect(Arr.map(decodeMyShifts(fromWidget.body).my_shifts, (shift) => shift.starts_at)).toEqual(
			Arr.map(mine, (shift) => shift.starts_at),
		)
		expect((await harness.request("GET", "/v2/alerts/oncall_overview", widget.secret)).status).toBe(403)

		await harness.dispose()
	})

	it("runs on-call schedule CRUD, answers who is on call and renders shifts around an override", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])

		const created = await harness.request(
			"POST",
			"/v2/alerts/oncall_schedules",
			key.secret,
			weeklySchedule,
		)
		expect(created.status, JSON.stringify(created.body)).toBe(200)
		expect(created.body).toMatchObject({
			object: "oncall_schedule",
			...weeklySchedule,
			description: null,
			chain_ids: [],
		})
		expect(created.body.id).toMatch(/^onc_/)
		const id: string = created.body.id
		const base = `/v2/alerts/oncall_schedules/${id}`

		const listed = await harness.request("GET", "/v2/alerts/oncall_schedules", key.secret)
		expect(listed.status).toBe(200)
		expect(listed.body.data.map((schedule: { id: string }) => schedule.id)).toEqual([id])

		const override = await harness.request("POST", `${base}/overrides`, key.secret, {
			user_id: "user_ben",
			starts_at: "2030-01-03T17:00:00.000Z",
			ends_at: "2030-01-04T08:00:00.000Z",
		})
		expect(override.status, JSON.stringify(override.body)).toBe(200)
		expect(override.body).toMatchObject({
			object: "oncall_override",
			schedule_id: id,
			user_id: "user_ben",
		})
		expect(override.body.id).toMatch(/^ovr_/)

		const covered = await harness.request("GET", `${base}/oncall?at=2030-01-03T19:00:00.000Z`, key.secret)
		expect(covered.status, JSON.stringify(covered.body)).toBe(200)
		expect(covered.body).toEqual({
			object: "oncall",
			schedule_id: id,
			at: "2030-01-03T19:00:00.000Z",
			shift: {
				user_id: "user_ben",
				starts_at: "2030-01-03T17:00:00.000Z",
				ends_at: "2030-01-04T08:00:00.000Z",
				source: { kind: "override", override_id: override.body.id },
			},
		})

		const shifts = await harness.request(
			"GET",
			`${base}/shifts?from=2029-12-31T08:00:00.000Z&to=2030-01-14T08:00:00.000Z`,
			key.secret,
		)
		expect(shifts.status, JSON.stringify(shifts.body)).toBe(200)
		expect(
			shifts.body.final.map((s: { user_id: string; starts_at: string }) => [s.user_id, s.starts_at]),
		).toEqual([
			["user_ana", "2029-12-31T08:00:00.000Z"],
			["user_ben", "2030-01-03T17:00:00.000Z"],
			["user_ana", "2030-01-04T08:00:00.000Z"],
			["user_ben", "2030-01-07T08:00:00.000Z"],
		])

		const overrides = await harness.request("GET", `${base}/overrides`, key.secret)
		expect(overrides.body.data.map((o: { id: string }) => o.id)).toEqual([override.body.id])
		const removed = await harness.request("DELETE", `${base}/overrides/${override.body.id}`, key.secret)
		expect(removed.body).toEqual({ id: override.body.id, object: "oncall_override", deleted: true })
		const back = await harness.request("GET", `${base}/oncall?at=2030-01-03T19:00:00.000Z`, key.secret)
		expect(back.body.shift.user_id).toBe("user_ana")
		const removedAgain = await harness.request(
			"DELETE",
			`${base}/overrides/${override.body.id}`,
			key.secret,
		)
		expect(removedAgain.status).toBe(404)
		expect(removedAgain.body.error.code).toBe("oncall_override_not_found")

		const renamed = await harness.request("PATCH", base, key.secret, {
			name: "Checkout paging",
			time_zone: "America/New_York",
		})
		expect(renamed.status, JSON.stringify(renamed.body)).toBe(200)
		expect(renamed.body).toMatchObject({ name: "Checkout paging", time_zone: "America/New_York" })

		const deleted = await harness.request("DELETE", base, key.secret)
		expect(deleted.body).toEqual({ id, object: "oncall_schedule", deleted: true })
		const gone = await harness.request("GET", base, key.secret)
		expect(gone.status).toBe(404)
		expect(gone.body.error.code).toBe("oncall_schedule_not_found")

		await harness.dispose()
	})

	it("pages a schedule and a user from a chain step, and keeps a paged schedule from being deleted", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const schedule = await harness.request(
			"POST",
			"/v2/alerts/oncall_schedules",
			key.secret,
			weeklySchedule,
		)
		const scheduleId: string = schedule.body.id
		const steps = [
			{
				targets: [
					{ type: "schedule", schedule_id: scheduleId },
					{ type: "user", user_id: "user_chen" },
				],
				wait_minutes: 10,
			},
		]
		const chain = await harness.request("POST", "/v2/alerts/escalation_chains", key.secret, {
			name: "API on-call",
			steps,
		})
		expect(chain.status, JSON.stringify(chain.body)).toBe(200)
		expect(chain.body.steps).toEqual(steps)
		const fetched = await harness.request(
			"GET",
			`/v2/alerts/escalation_chains/${chain.body.id}`,
			key.secret,
		)
		expect(fetched.body.steps).toEqual(steps)

		const paged = await harness.request("GET", `/v2/alerts/oncall_schedules/${scheduleId}`, key.secret)
		expect(paged.body.chain_ids).toEqual([chain.body.id])
		const inUse = await harness.request("DELETE", `/v2/alerts/oncall_schedules/${scheduleId}`, key.secret)
		expect(inUse.status).toBe(409)
		expect(inUse.body.error.code).toBe("oncall_schedule_in_use")

		const unknownSchedule = await harness.request("POST", "/v2/alerts/escalation_chains", key.secret, {
			name: "Nowhere",
			steps: [
				{
					targets: [
						{
							type: "schedule",
							schedule_id: encodePublicId("onc", "0b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80"),
						},
					],
					wait_minutes: 5,
				},
			],
		})
		expect(unknownSchedule.status).toBe(400)
		expect(unknownSchedule.body.error.message).toContain("on-call schedule")

		await harness.request("DELETE", `/v2/alerts/escalation_chains/${chain.body.id}`, key.secret)
		const deleted = await harness.request(
			"DELETE",
			`/v2/alerts/oncall_schedules/${scheduleId}`,
			key.secret,
		)
		expect(deleted.body).toEqual({ id: scheduleId, object: "oncall_schedule", deleted: true })

		await harness.dispose()
	})

	it("names the wire field and what is wrong with it when an on-call request is refused", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const created = await harness.request(
			"POST",
			"/v2/alerts/oncall_schedules",
			key.secret,
			weeklySchedule,
		)
		const base = `/v2/alerts/oncall_schedules/${created.body.id}`
		const [layer] = weeklySchedule.layers
		const create = (body: unknown) =>
			harness.request("POST", "/v2/alerts/oncall_schedules", key.secret, body)
		const responses = await Promise.all([
			create({ ...weeklySchedule, layers: [{ ...layer, starts_at: "1960-01-01T00:00:00.000Z" }] }),
			create({ ...weeklySchedule, layers: [{ ...layer, participants: [] }] }),
			create({ ...weeklySchedule, layers: [] }),
			create({ ...weeklySchedule, layers: [{ ...layer, starts_at: "next monday" }] }),
			create({
				...weeklySchedule,
				layers: [
					{ ...layer, restrictions: [{ weekdays: [], start_time: "18:00", end_time: "08:00" }] },
				],
			}),
			harness.request("POST", `${base}/overrides`, key.secret, {
				user_id: "user_ben",
				starts_at: "1969-12-31T23:59:59.000Z",
				ends_at: "2030-01-04T08:00:00.000Z",
			}),
			harness.request("GET", `${base}/oncall?at=yesterday`, key.secret),
		])
		expect(
			Arr.map(responses, (response) => [
				response.status,
				response.body.error.param,
				response.body.error.message,
			]),
		).toEqual([
			[400, "layers[0].starts_at", "layers[0].starts_at: must be on or after 1970-01-01T00:00:00Z"],
			[400, "layers[0].participants", "layers[0].participants: needs at least one member"],
			[400, "layers", "layers: needs at least one layer"],
			[
				400,
				"layers[0].starts_at",
				"layers[0].starts_at: is not a valid ISO-8601 UTC timestamp, e.g. 2026-07-15T12:34:56.000Z",
			],
			[
				400,
				"layers[0].restrictions[0].weekdays",
				"layers[0].restrictions[0].weekdays: needs at least one weekday",
			],
			[400, "starts_at", "starts_at: must be on or after 1970-01-01T00:00:00Z"],
			[400, "at", "at: is not a valid ISO-8601 UTC timestamp, e.g. 2026-07-15T12:34:56.000Z"],
		])

		await harness.dispose()
	})

	it("rejects bad on-call times and layers with 400s, unknown schedules with 404 and read-only writes with 403", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const created = await harness.request(
			"POST",
			"/v2/alerts/oncall_schedules",
			key.secret,
			weeklySchedule,
		)
		const base = `/v2/alerts/oncall_schedules/${created.body.id}`
		const [layer] = weeklySchedule.layers

		const badRequests = await Promise.all([
			harness.request("GET", `${base}/oncall?at=yesterday`, key.secret),
			harness.request("GET", `${base}/shifts?from=2030-01-01`, key.secret),
			harness.request(
				"GET",
				`${base}/shifts?from=2030-01-14T00:00:00.000Z&to=2030-01-01T00:00:00.000Z`,
				key.secret,
			),
			harness.request("POST", "/v2/alerts/oncall_schedules", key.secret, {
				...weeklySchedule,
				time_zone: "Mars/Olympus",
			}),
			harness.request("POST", "/v2/alerts/oncall_schedules", key.secret, {
				...weeklySchedule,
				layers: [{ ...layer, participants: [] }],
			}),
			harness.request("POST", `${base}/overrides`, key.secret, {
				user_id: "user_ben",
				starts_at: "2030-01-04T08:00:00.000Z",
				ends_at: "2030-01-03T17:00:00.000Z",
			}),
			harness.request("POST", `${base}/overrides`, key.secret, {
				user_id: "user_ben",
				starts_at: "2020-01-03T17:00:00.000Z",
				ends_at: "2020-01-04T08:00:00.000Z",
			}),
			// Valid ISO timestamps before 1970: not storable instants, so a 400 rather than a 500.
			harness.request("POST", "/v2/alerts/oncall_schedules", key.secret, {
				...weeklySchedule,
				layers: [{ ...layer, starts_at: "1960-01-01T00:00:00.000Z" }],
			}),
			harness.request("PATCH", base, key.secret, {
				layers: [{ ...layer, starts_at: "1969-12-31T23:59:59.000Z" }],
			}),
			harness.request("POST", `${base}/overrides`, key.secret, {
				user_id: "user_ben",
				starts_at: "1960-01-01T00:00:00.000Z",
				ends_at: "2030-01-04T08:00:00.000Z",
			}),
		])
		for (const response of badRequests) {
			expect(response.status, JSON.stringify(response.body)).toBe(400)
			expect(response.body.error.type).toBe("invalid_request_error")
		}

		const unknown = `/v2/alerts/oncall_schedules/${encodePublicId("onc", "0b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80")}`
		const missing = await Promise.all([
			harness.request("GET", `${unknown}/oncall`, key.secret),
			harness.request("PATCH", unknown, key.secret, { name: "Nope" }),
			harness.request(
				"DELETE",
				`${base}/overrides/${encodePublicId("ovr", "0b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80")}`,
				key.secret,
			),
		])
		expect(Arr.map(missing, (response) => response.status)).toEqual([404, 404, 404])

		const readOnly = await harness.bootstrapKey(["alerts:read"])
		const read = await harness.request(
			"GET",
			`${base}/oncall?at=2030-01-03T19:00:00.000Z`,
			readOnly.secret,
		)
		expect(read.body.shift.user_id).toBe("user_ana")
		const denied = await Promise.all([
			harness.request("POST", "/v2/alerts/oncall_schedules", readOnly.secret, weeklySchedule),
			harness.request("POST", `${base}/overrides`, readOnly.secret, {
				user_id: "user_ben",
				starts_at: "2030-01-03T17:00:00.000Z",
				ends_at: "2030-01-04T08:00:00.000Z",
			}),
			harness.request("DELETE", base, readOnly.secret),
		])
		expect(Arr.map(denied, (response) => response.status)).toEqual([403, 403, 403])

		await harness.dispose()
	})

	it("names the step field and what is wrong when escalation chain steps are empty or too long", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const primary = await createWebhook(harness, key.secret, "primary")
		const target = { type: "destination", destination_id: primary.body.id }
		const step = { targets: [target], wait_minutes: 10 }
		const created = await harness.request("POST", "/v2/alerts/escalation_chains", key.secret, {
			name: "Paging",
			steps: [step],
		})
		expect(created.status, JSON.stringify(created.body)).toBe(200)
		const post = (body: unknown) =>
			harness.request("POST", "/v2/alerts/escalation_chains", key.secret, body)
		const patch = (body: unknown) =>
			harness.request("PATCH", `/v2/alerts/escalation_chains/${created.body.id}`, key.secret, body)

		const responses = await Promise.all([
			post({ name: "Empty", steps: [] }),
			post({ name: "No targets", steps: [{ targets: [], wait_minutes: 10 }] }),
			post({ name: "Long", steps: Arr.makeBy(11, () => step) }),
			post({ name: "Wide", steps: [{ targets: Arr.makeBy(11, () => target), wait_minutes: 10 }] }),
			patch({ steps: [] }),
			patch({ steps: [step, { targets: [], wait_minutes: 5 }] }),
		])
		expect(
			Arr.map(responses, (response) => [
				response.status,
				response.body.error.param,
				response.body.error.message,
			]),
		).toEqual([
			[400, "steps", "steps: needs at least one step"],
			[400, "steps[0].targets", "steps[0].targets: needs at least one target"],
			[400, "steps", "steps: allows at most 10 steps"],
			[400, "steps[0].targets", "steps[0].targets: allows at most 10 targets per step"],
			[400, "steps", "steps: needs at least one step"],
			[400, "steps[1].targets", "steps[1].targets: needs at least one target"],
		])

		await harness.dispose()
	})

	it("refuses to delete a destination only an escalation chain uses, naming chains in the conflict", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const primary = await createWebhook(harness, key.secret, "primary")
		const chain = await harness.request("POST", "/v2/alerts/escalation_chains", key.secret, {
			name: "Chain only",
			steps: [
				{ targets: [{ type: "destination", destination_id: primary.body.id }], wait_minutes: 10 },
			],
		})
		expect(chain.status, JSON.stringify(chain.body)).toBe(200)

		const conflicted = await harness.request(
			"DELETE",
			`/v2/alerts/destinations/${primary.body.id}`,
			key.secret,
		)
		expect([conflicted.status, conflicted.body.error.code, conflicted.body.error.message]).toEqual([
			409,
			"alert_destination_in_use",
			"The alert destination is currently used by one or more alert rules or escalation chains.",
		])

		await harness.dispose()
	})

	it("creates, lists, extends and ends an alert silence", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const { rule } = await createWebhookAndRule(harness, key.secret)

		const created = await harness.request("POST", "/v2/alerts/silences", key.secret, {
			reason: "Deploying checkout v2.3",
			matchers: { rule_ids: [rule.body.id], services: ["checkout"] },
			duration_minutes: 60,
		})
		expect(created.status).toBe(200)
		expect(created.body).toMatchObject({
			object: "alert_silence",
			status: "active",
			matchers: { rule_ids: [rule.body.id], services: ["checkout"] },
		})
		expect(created.body.id).toMatch(/^sil_/)
		expect(Date.parse(created.body.ends_at) - Date.parse(created.body.starts_at)).toBe(60 * 60_000)
		const id: string = created.body.id

		const active = await harness.request("GET", "/v2/alerts/silences?status=active", key.secret)
		expect(active.body.data.map((silence: { id: string }) => silence.id)).toEqual([id])

		const endsAt = DateTime.formatIso(DateTime.makeUnsafe(Date.parse(created.body.ends_at) + 60 * 60_000))
		const extended = await harness.request("PATCH", `/v2/alerts/silences/${id}`, key.secret, {
			ends_at: endsAt,
		})
		expect(extended.status).toBe(200)
		expect(extended.body.ends_at).toBe(endsAt)

		const ended = await harness.request("POST", `/v2/alerts/silences/${id}/end`, key.secret)
		expect(ended.status).toBe(200)
		expect(ended.body.status).toBe("ended")
		const stillActive = await harness.request("GET", "/v2/alerts/silences?status=active", key.secret)
		expect(stillActive.body.data).toEqual([])

		const unknownId = Schema.encodeSync(AlertSilencePublicId)(
			Schema.decodeSync(AlertSilenceId)("0b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80"),
		)
		const missing = await harness.request("GET", `/v2/alerts/silences/${unknownId}`, key.secret)
		expect(missing.status).toBe(404)

		await harness.dispose()
	})

	it("rejects a silence without a matcher, an end or a sensible window", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const post = (body: unknown) => harness.request("POST", "/v2/alerts/silences", key.secret, body)

		const noMatcher = await post({ reason: "x", matchers: {}, duration_minutes: 10 })
		const noEnd = await post({ reason: "x", matchers: { tags: ["db"] } })
		const both = await post({
			reason: "x",
			matchers: { tags: ["db"] },
			duration_minutes: 10,
			ends_at: DateTime.formatIso(DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds + 60_000)),
		})
		const tooLong = await post({
			reason: "x",
			matchers: { tags: ["db"] },
			duration_minutes: 31 * 24 * 60,
		})
		const ended = await post({
			reason: "x",
			matchers: { tags: ["db"] },
			ends_at: DateTime.formatIso(DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds - 60_000)),
		})
		for (const response of [noMatcher, noEnd, both, tooLong, ended]) {
			expect(response.status).toBe(400)
			expect(response.body.error.type).toBe("invalid_request_error")
		}

		const readOnly = await harness.bootstrapKey(["alerts:read"])
		const denied = await harness.request("POST", "/v2/alerts/silences", readOnly.secret, {
			reason: "x",
			matchers: { tags: ["db"] },
			duration_minutes: 10,
		})
		expect(denied.status).toBe(403)

		await harness.dispose()
	})
	it("creates, lists, updates and deletes a maintenance window and names it on its silences", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const schedule = {
			type: "weekly",
			time_zone: "Europe/Berlin",
			days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
			start_time: "02:00",
			duration_minutes: 60,
		}

		const created = await harness.request("POST", "/v2/alerts/maintenance_windows", key.secret, {
			name: "Nightly vacuum",
			matchers: { services: ["checkout"] },
			schedule,
		})
		expect(created.status).toBe(200)
		expect(created.body).toMatchObject({
			object: "alert_maintenance_window",
			name: "Nightly vacuum",
			reason: null,
			schedule,
			exclude_from_baselines: true,
			enabled: true,
		})
		expect(created.body.id).toMatch(/^mw_/)
		expect(created.body.next_occurrence).not.toBeNull()
		const id: string = created.body.id

		const listed = await harness.request("GET", "/v2/alerts/maintenance_windows", key.secret)
		expect(listed.body.data.map((window: { id: string }) => window.id)).toEqual([id])

		const silences = await harness.request("GET", "/v2/alerts/silences", key.secret)
		const occurrences = silences.body.data.filter(
			(silence: { maintenance_window_id: string | null }) => silence.maintenance_window_id === id,
		)
		expect(occurrences.length).toBeGreaterThan(0)
		expect(occurrences[0].reason).toBe("Maintenance: Nightly vacuum")

		// A manual silence is left out when the list is filtered to the window.
		const manual = await harness.request("POST", "/v2/alerts/silences", key.secret, {
			reason: "Deploy",
			matchers: { services: ["cart"] },
			ends_at: DateTime.formatIso(
				DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds + 60 * 60_000),
			),
		})
		expect(manual.status).toBe(200)
		const filtered = await harness.request(
			"GET",
			`/v2/alerts/silences?maintenance_window_id=${id}`,
			key.secret,
		)
		expect(filtered.status).toBe(200)
		expect(filtered.body.data.map((silence: { id: string }) => silence.id)).toEqual(
			occurrences.map((silence: { id: string }) => silence.id),
		)
		expect(filtered.body.data.map((silence: { id: string }) => silence.id)).not.toContain(manual.body.id)
		const badFilter = await harness.request(
			"GET",
			"/v2/alerts/silences?maintenance_window_id=nope",
			key.secret,
		)
		expect(badFilter.status).toBe(400)

		// The window owns its silences: ending or editing one through the silence API is refused.
		const silenceId: string = occurrences[0].id
		const endRefused = await harness.request("POST", `/v2/alerts/silences/${silenceId}/end`, key.secret)
		const editRefused = await harness.request("PATCH", `/v2/alerts/silences/${silenceId}`, key.secret, {
			reason: "mine now",
		})
		for (const refused of [endRefused, editRefused]) {
			expect(refused.status).toBe(400)
			expect(refused.body.error.message).toBe(
				"This silence belongs to maintenance window Nightly vacuum; edit or disable the window instead",
			)
		}

		const updated = await harness.request("PATCH", `/v2/alerts/maintenance_windows/${id}`, key.secret, {
			reason: "Weekly index rebuild",
		})
		expect(updated.status).toBe(200)
		expect(updated.body.reason).toBe("Weekly index rebuild")

		const deleted = await harness.request("DELETE", `/v2/alerts/maintenance_windows/${id}`, key.secret)
		expect(deleted.body).toEqual({ id, object: "alert_maintenance_window", deleted: true })
		const missing = await harness.request("GET", `/v2/alerts/maintenance_windows/${id}`, key.secret)
		expect(missing.status).toBe(404)

		await harness.dispose()
	})

	it("rejects a maintenance window without a matcher or a valid schedule", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["alerts:write"])
		const post = (body: unknown) =>
			harness.request("POST", "/v2/alerts/maintenance_windows", key.secret, body)
		const weekly = {
			type: "weekly",
			time_zone: "UTC",
			days: ["sat"],
			start_time: "02:00",
			duration_minutes: 60,
		}

		const responses = await Promise.all([
			post({ name: "x", matchers: {}, schedule: weekly }),
			post({
				name: "x",
				matchers: { tags: ["db"] },
				schedule: { ...weekly, time_zone: "Mars/Olympus" },
			}),
			post({ name: "x", matchers: { tags: ["db"] }, schedule: { ...weekly, days: [] } }),
			post({
				name: "x",
				matchers: { tags: ["db"] },
				schedule: {
					type: "once",
					starts_at: DateTime.formatIso(
						DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds - 2 * 60 * 60_000),
					),
					ends_at: DateTime.formatIso(
						DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds - 60 * 60_000),
					),
				},
			}),
		])
		for (const response of responses) {
			expect(response.status).toBe(400)
			expect(response.body.error.type).toBe("invalid_request_error")
		}

		const readOnly = await harness.bootstrapKey(["alerts:read"])
		const denied = await harness.request("POST", "/v2/alerts/maintenance_windows", readOnly.secret, {
			name: "x",
			matchers: { tags: ["db"] },
			schedule: weekly,
		})
		expect(denied.status).toBe(403)

		await harness.dispose()
	})
})
