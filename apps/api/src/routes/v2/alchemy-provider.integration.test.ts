import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { LiveActivitiesService } from "@maple/backend-notifications/push/LiveActivitiesService"
import { MobileDevicesService } from "@maple/backend-notifications/push/MobileDevicesService"
import { ApnsClient } from "@maple/backend-platform/Apns"
import { MobilePushService } from "@maple/backend-notifications/push/MobilePushService"
import { OrgMembershipService } from "@maple/backend-core/auth/OrgMembershipService"
import { AlertDeliveryService } from "@maple/backend-alerting/AlertDeliveryService"
import { AlertMemberNotifier } from "@maple/backend-alerting/AlertMemberNotifier"
import { ChatAlertPoster } from "@maple/backend-notifications/ChatAlertPoster"
/**
 * Integration test for the `@maple-dev/alchemy` provider package
 * (`packages/alchemy-maple`): drives the real provider lifecycle functions
 * (reconcile / read / delete) through the real v2 handlers over PGlite,
 * with the package's own HTTP client routed at the in-process web handler
 * via a custom `fetch`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Clock, ConfigProvider, Context, Effect, Layer, ManagedRuntime, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OrgId, UserId } from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import { BucketCacheService } from "@maple/query-engine/caching"
import { EdgeCacheService } from "@maple/cache"
import { noopSession } from "alchemy/Report"
import { Stack } from "alchemy/Stack"
import { Stage } from "alchemy/Stage"
import {
	AlertDestination,
	AlertDestinationProvider,
} from "../../../../../packages/alchemy-maple/src/AlertDestination.ts"
import {
	AlertRule,
	AlertRuleProvider,
	type AlertRuleProps,
} from "../../../../../packages/alchemy-maple/src/AlertRule.ts"
import {
	OnCallSchedule,
	OnCallScheduleProvider,
	EscalationChain,
	EscalationChainProvider,
} from "../../../../../packages/alchemy-maple/src/OnCall.ts"
import { ApiKey, ApiKeyProvider } from "../../../../../packages/alchemy-maple/src/ApiKey.ts"
import { Dashboard, DashboardProvider } from "../../../../../packages/alchemy-maple/src/Dashboard.ts"
import { make as makeMapleApi, MapleApi } from "../../../../../packages/alchemy-maple/src/MapleApi.ts"
import { MapleEnvironment } from "../../../../../packages/alchemy-maple/src/MapleEnvironment.ts"
import { CacheBackendLive } from "@maple/backend-platform/CacheBackendLive"
import { EmailService } from "@maple/backend-platform/EmailService"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"

import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { AlertRuntime, AlertsService } from "@maple/backend-alerting/AlertsService"
import { UptimeAlertSource } from "@maple/backend-alerting/uptime/UptimeAlertSource"
import { SloAlertSource } from "@maple/backend-alerting/slos/SloAlertSource"
import { AuditTrailService } from "@maple/backend-core/audit-trail/AuditTrailService"
import { CostBudgetSource, makeCostBudgetSource } from "@maple/backend-cost/CostBudgetSource"
import { AlertDestinationDelivery } from "@maple/backend-notifications/AlertDestinationDelivery"
import { AlertDestinationsService } from "@maple/backend-notifications/AlertDestinationsService"
import { AlertReadModelsService } from "@maple/backend-alerting/AlertReadModelsService"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { OnCallSchedulesService } from "@maple/backend-alerting/OnCallSchedulesService"
import { EscalationChainsService } from "@maple/backend-alerting/EscalationChainsService"
import { LinearOAuthService } from "@maple/backend-integrations/oauth/LinearOAuthService"
import { LinearIssueTracker } from "@maple/backend-notifications/LinearIssueTracker"
import { OrgClickHouseRuntimeConfig } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import {
	ApiV2RateLimiterAllowAllLayer,
	makeWarehouseServiceStub,
	OrgMembersServiceStubLayer,
	TelemetryServiceStubsLayer,
	WarehouseServiceStubLayer,
} from "./v2-test-support"
import { DashboardWidgetDataService } from "@maple/backend-observability/dashboards/DashboardWidgetDataService"
import { HttpV2DashboardsLive } from "./dashboards.http"
import { HttpV2AlertDestinationsLive } from "./alert-destinations.http"
import { HttpV2AlertRulesLive } from "./alert-rules.http"
import { HttpV2OnCallSchedulesLive } from "./oncall-schedules.http"
import { HttpV2EscalationChainsLive } from "./escalation-chains.http"
import { HttpV2ApiKeysLive } from "./api-keys.http"
import { InvestigationService } from "@maple/backend-errors/InvestigationService"
import { compiledQueryOf } from "@maple/query-engine/execution"
import { InvestigationStarter } from "@maple/backend-errors/InvestigationStarter"
import { SloReadService } from "@maple/backend-alerting/slos/SloReadService"
import { PromqlQueryService } from "@maple/backend-core/promql/PromqlQueryService"
import { InvestigationAlertHooks } from "@maple/backend-errors/investigation-alert-hooks"

const freshDb = useFreshTestDb()

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3486",
			MCP_PORT: "3487",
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

/** The v2 CRUD endpoints exercised here never reach the warehouse. */
const warehouseStub = makeWarehouseServiceStub({
	query: () => Effect.die(new Error("unexpected warehouse pipe query")),
	rawSqlQuery: () => Effect.succeed([]),
	compiledQuery: (_tenant, compiled) => compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
	compiledQueryFirst: () => Effect.die(new Error("unexpected compiled query")),
	ingest: () => Effect.void,
})

const session = noopSession

const makeHarness = () => {
	const testDb = freshDb()
	const configLive = testConfig()
	const envLive = EnvTestLive.pipe(Layer.provide(configLive))
	const orgProductLive = OrgProductService.layer.pipe(Layer.provide(envLive))
	const warehouseLive = Layer.succeed(WarehouseQueryService, warehouseStub)
	const edgeCacheLive = EdgeCacheService.layer.pipe(Layer.provide(CacheBackendLive))
	const bucketCacheLive = BucketCacheService.layer.pipe(Layer.provide(edgeCacheLive))
	const queryEngineLive = Layer.effect(QueryEngineService, QueryEngineService.make).pipe(
		Layer.provide(Layer.effect(PromqlQueryService, PromqlQueryService.make)),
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
	const linearOAuthLive = LinearOAuthService.layer.pipe(
		Layer.provide(Layer.mergeAll(envLive, testDb.layer)),
	)
	const linearIssuesLive = Layer.effect(LinearIssueTracker, LinearIssueTracker.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(Layer.mergeAll(linearOAuthLive, testDb.layer)),
	)
	const emailLive = Layer.succeed(EmailService, {
		isConfigured: false,
		send: () => Effect.void,
	})
	const orgMembersLive = Layer.mock(OrgMembersService)({
		resolveMembers: () => Effect.succeed([]),
	})
	// Held by AlertsService only to hand an autonomous investigation turn its `submit_diagnosis`
	// tool; nothing in these tests starts one. The real layer is cheap — Env plus the database.
	const investigationsLive = InvestigationService.layer.pipe(
		Layer.provide(Layer.mergeAll(envLive, testDb.layer, InvestigationAlertHooks.noop)),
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
	const alertDeliveryLive = Layer.effect(AlertDeliveryService, AlertDeliveryService.make).pipe(
		Layer.provide(ChatAlertPoster.layer),
		Layer.provide(
			Layer.mergeAll(
				envLive,
				testDb.layer,
				runtimeLive,
				destinationDeliveryLive,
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
				alertDeliveryLive,
				UptimeAlertSource.layer.pipe(Layer.provide(testDb.layer)),
				Layer.effect(SloAlertSource, SloAlertSource.make).pipe(
					Layer.provide(Layer.effect(SloReadService, SloReadService.make)),
					Layer.provide(Layer.mergeAll(testDb.layer, warehouseLive)),
				),
				Layer.effect(AuditTrailService, AuditTrailService.make).pipe(Layer.provide(warehouseLive)),
				Layer.effect(CostBudgetSource, makeCostBudgetSource).pipe(
					Layer.provide(Layer.mergeAll(testDb.layer, warehouseLive, queryEngineLive)),
				),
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
		Layer.mergeAll(
			Layer.effect(OnCallSchedulesService, OnCallSchedulesService.make),
			Layer.effect(EscalationChainsService, EscalationChainsService.make),
		).pipe(Layer.provide(runtimeLive), Layer.provide(OrgMembersServiceStubLayer)),
		alertsLive,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(
			MapleApiV2.groups.dashboards,
			MapleApiV2.groups.alertDestinations,
			MapleApiV2.groups.alertRules,
			MapleApiV2.groups.oncallSchedules,
			MapleApiV2.groups.escalationChains,
			MapleApiV2.groups.apiKeys,
		),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				HttpV2DashboardsLive.pipe(
					Layer.provide(
						Layer.effect(DashboardWidgetDataService, DashboardWidgetDataService.make).pipe(
							// Over the inert warehouse, not the real one `PromqlQueryService.layer` brings.
							Layer.provide(Layer.effect(PromqlQueryService, PromqlQueryService.make)),
						),
					),
				),
				HttpV2AlertDestinationsLive,
				HttpV2AlertRulesLive,
				HttpV2OnCallSchedulesLive,
				HttpV2EscalationChainsLive,
				HttpV2ApiKeysLive,
			),
		),
		Layer.provide(WarehouseServiceStubLayer),
		Layer.provide(TelemetryServiceStubsLayer),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(AuditLogService.layerMemory),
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
	const ORG = Schema.decodeSync(OrgId)("org_alchemy_e2e")
	const USER = Schema.decodeSync(UserId)("user_alchemy_e2e")

	const bootstrapKey = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				// No scopes = legacy full access; API-key tenants carry the root role.
				return yield* service.create(ORG, USER, { name: "alchemy-provider-test" })
			}),
		)

	/** Route the provider package's HTTP client at the in-process handler. */
	const providerLayers = (secret: string) => {
		const fetchToHandler = ((input: RequestInfo | URL, init?: RequestInit) =>
			handler(new Request(input, init), Context.empty())) as typeof globalThis.fetch
		const clientLive = Layer.effect(MapleApi, makeMapleApi).pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchToHandler)),
			Layer.provide(
				Layer.succeed(MapleEnvironment, {
					baseUrl: "http://maple.test",
					apiKey: Redacted.make(secret),
				}),
			),
		)
		return Layer.mergeAll(
			DashboardProvider(),
			AlertDestinationProvider(),
			AlertRuleProvider(),
			OnCallScheduleProvider(),
			EscalationChainProvider(),
			ApiKeyProvider(),
		).pipe(
			Layer.provideMerge(clientLive),
			Layer.provideMerge(
				Layer.mergeAll(
					Layer.succeed(Stack, {
						name: "api-integration",
						stage: "test",
						resources: {},
						bindings: {},
						actions: {},
					}),
					Layer.succeed(Stage, "test"),
				),
			),
		)
	}

	return {
		bootstrapKey,
		providerLayers,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

describe("@maple-dev/alchemy providers against the real v2 handlers", () => {
	it("runs the full dashboard lifecycle: create → noop → drift patch → delete", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const layers = harness.providerLayers(key.secret)

		await Effect.runPromise(
			Effect.gen(function* () {
				const provider = yield* Dashboard.Provider

				const created = yield* provider.reconcile({
					id: "ops",
					fqn: "ops",
					instanceId: "i-1",
					news: { name: "Operations", tags: ["production"] },
					olds: undefined,
					output: undefined,
					session,
					bindings: [],
				})
				expect(created.dashboardId).toMatch(/^dash_/)

				// Steady state: no drift, no mutation (updated name unchanged).
				const steady = yield* provider.reconcile({
					id: "ops",
					fqn: "ops",
					instanceId: "i-1",
					news: { name: "Operations", tags: ["production"] },
					olds: { name: "Operations", tags: ["production"] },
					output: created,
					session,
					bindings: [],
				})
				expect(steady.dashboardId).toBe(created.dashboardId)

				// Drift: rename via PATCH, id stable.
				const renamed = yield* provider.reconcile({
					id: "ops",
					fqn: "ops",
					instanceId: "i-1",
					news: { name: "Operations v2", tags: ["production"] },
					olds: { name: "Operations", tags: ["production"] },
					output: created,
					session,
					bindings: [],
				})
				expect(renamed.dashboardId).toBe(created.dashboardId)
				expect(renamed.name).toBe("Operations v2")

				const observed = yield* provider.read!({
					id: "ops",
					fqn: "ops",
					instanceId: "i-1",
					olds: { name: "Operations v2" },
					output: renamed,
				})
				expect(observed?.name).toBe("Operations v2")

				// Delete, then read sees nothing; second delete tolerates the 404.
				yield* provider.delete({
					id: "ops",
					fqn: "ops",
					instanceId: "i-1",
					olds: { name: "Operations v2" },
					output: renamed,
					session,
					bindings: [],
				})
				const gone = yield* provider.read!({
					id: "ops",
					fqn: "ops",
					instanceId: "i-1",
					olds: { name: "Operations v2" },
					output: renamed,
				})
				expect(gone).toBeUndefined()
				yield* provider.delete({
					id: "ops",
					fqn: "ops",
					instanceId: "i-1",
					olds: { name: "Operations v2" },
					output: renamed,
					session,
					bindings: [],
				})
			}).pipe(Effect.provide(layers)) as Effect.Effect<void>,
		)
		await harness.dispose()
	})

	it("wires destination → rule, recovers owned rules, and deletes cleanly", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const layers = harness.providerLayers(key.secret)

		await Effect.runPromise(
			Effect.gen(function* () {
				const destinations = yield* AlertDestination.Provider
				const rules = yield* AlertRule.Provider

				const dest = yield* destinations.reconcile({
					id: "hook",
					fqn: "hook",
					instanceId: "i-1",
					news: { type: "webhook", name: "Ops hook", url: "https://example.com/hooks/maple" },
					olds: undefined,
					output: undefined,
					session,
					bindings: [],
				})
				expect(dest.destinationId).toMatch(/^dest_/)
				const destinationProps = {
					type: "webhook" as const,
					name: "Ops hook",
					url: "https://example.com/hooks/maple",
				}
				const disabled = yield* destinations.reconcile({
					id: "hook",
					fqn: "hook",
					instanceId: "i-1",
					session,
					bindings: [],
					news: { ...destinationProps, enabled: false },
					olds: destinationProps,
					output: dest,
				})
				expect(disabled.enabled).toBe(false)
				const restored = yield* destinations.reconcile({
					id: "hook",
					fqn: "hook",
					instanceId: "i-1",
					session,
					bindings: [],
					news: destinationProps,
					olds: { ...destinationProps, enabled: false },
					output: disabled,
				})
				expect(restored.enabled).toBe(true)

				const ruleProps = {
					name: "Checkout error rate",
					severity: "critical" as const,
					signal_type: "error_rate" as const,
					comparator: "gt" as const,
					threshold: 0.05,
					window_minutes: 5,
					destination_ids: [dest.destinationId],
				}
				const rule = yield* rules.reconcile({
					id: "checkout-errors",
					fqn: "checkout-errors",
					instanceId: "i-1",
					news: ruleProps,
					olds: undefined,
					output: undefined,
					session,
					bindings: [],
				})
				expect(rule.ruleId).toMatch(/^alrt_/)
				expect(rule.configuration?.tags).toEqual([expect.stringMatching(/^alchemy:[a-f0-9]{24}$/)])
				expect(rule.configuration?.threshold).toBe(0.05)
				// A matching name alone does not authorize a different logical resource.
				const collision = yield* Effect.flip(
					rules.reconcile({
						id: "foreign",
						fqn: "foreign",
						instanceId: "i-2",
						session,
						bindings: [],
						news: { ...ruleProps, threshold: 0.9 },
						olds: undefined,
						output: undefined,
					}),
				)
				expect(collision._tag).toBe("@maple/alchemy/errors/AlertRuleOwnershipError")

				// Lost state is recovered using the matching stack/stage/resource ownership tag.
				const adopted = yield* rules.reconcile({
					id: "checkout-errors",
					fqn: "checkout-errors",
					instanceId: "i-1",
					news: ruleProps,
					olds: undefined,
					output: undefined,
					session,
					bindings: [],
				})
				expect(adopted.ruleId).toBe(rule.ruleId)

				const updated = yield* rules.reconcile({
					id: "checkout-errors",
					fqn: "checkout-errors",
					instanceId: "i-1",
					news: { ...ruleProps, threshold: 0.1 },
					olds: ruleProps,
					output: rule,
					session,
					bindings: [],
				})
				expect(updated.ruleId).toBe(rule.ruleId)
				expect(updated.configuration?.threshold).toBe(0.1)

				// Delete rule first (destination delete conflicts while referenced).
				yield* rules.delete({
					id: "checkout-errors",
					fqn: "checkout-errors",
					instanceId: "i-1",
					olds: ruleProps,
					output: updated,
					session,
					bindings: [],
				})
				yield* destinations.delete({
					id: "hook",
					fqn: "hook",
					instanceId: "i-1",
					olds: { type: "webhook", name: "Ops hook", url: "https://example.com/hooks/maple" },
					output: dest,
					session,
					bindings: [],
				})
				const goneRules = yield* rules.list()
				expect(goneRules).toHaveLength(0)
			}).pipe(Effect.provide(layers)) as Effect.Effect<void>,
		)
		await harness.dispose()
	})

	it("keeps a shift swap, updates paging in place and detaches the chain on return to a flat rule", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const resource = (id: string) => ({
			id,
			fqn: id,
			instanceId: id,
			session,
			bindings: [],
			olds: undefined,
			output: undefined,
		})

		await Effect.runPromise(
			Effect.gen(function* () {
				const api = yield* MapleApi
				const schedules = yield* OnCallSchedule.Provider
				const chains = yield* EscalationChain.Provider
				const rules = yield* AlertRule.Provider
				const destinations = yield* AlertDestination.Provider
				const hook = { type: "webhook", name: "Ops", url: "https://example.com/ops" } as const
				const dest = yield* destinations.reconcile({ ...resource("hook"), news: hook })
				const rotation = {
					name: "Primary",
					time_zone: "Europe/Stockholm",
					layers: [
						{
							name: "Daily",
							participants: ["user_ana", "user_ben"],
							starts_at: "2026-01-05T09:00:00+01:00",
							rotation: { kind: "daily", handoff_time: "09:00" },
						},
					],
				} as const
				const schedule = yield* schedules.reconcile({ ...resource("rotation"), news: rotation })
				expect(yield* schedules.reconcile({ ...resource("rotation"), news: rotation })).toEqual(
					schedule,
				)
				const base = `/v2/alerts/oncall_schedules/${schedule.scheduleId}`
				yield* api.post(`${base}/overrides`, {
					user_id: "user_ben",
					starts_at: "2030-01-03T17:00:00Z",
					ends_at: "2030-01-04T08:00:00Z",
				})
				const weekly = {
					...rotation,
					layers: [
						{
							...rotation.layers[0],
							rotation: { kind: "weekly", handoff_weekday: "mon", handoff_time: "09:00" },
						},
					],
				} as const
				const updated = yield* schedules.reconcile({
					...resource("rotation"),
					news: weekly,
					olds: rotation,
					output: schedule,
				})
				expect(updated.scheduleId).toBe(schedule.scheduleId)
				expect(yield* api.get(`${base}/oncall?at=2030-01-03T19:00:00Z`)).toMatchObject({
					shift: { user_id: "user_ben", source: { kind: "override" } },
				})

				const policy = {
					name: "Page primary",
					steps: [
						{
							wait_minutes: 5,
							targets: [{ type: "schedule", schedule_id: schedule.scheduleId }],
						},
						{
							wait_minutes: 10,
							targets: [
								{ type: "user", user_id: "user_ben" },
								{ type: "destination", destination_id: dest.destinationId },
							],
						},
					],
				} as const
				const chain = yield* chains.reconcile({
					...resource("policy"),
					news: { ...policy, repeat_count: 1 },
				})
				const tracked = { ...resource("policy"), output: chain, olds: chain.configuration }
				const once = yield* chains.reconcile({ ...tracked, news: policy })
				expect(once).toMatchObject({ chainId: chain.chainId, configuration: { repeat_count: 0 } })
				const common = {
					name: "Errors",
					signal_type: "error_rate",
					comparator: "gt",
					window_minutes: 5,
				} as const
				const warning = {
					severity: "warning" as const,
					value: 0.02,
					destination_ids: [dest.destinationId],
				}
				const critical = {
					severity: "critical" as const,
					value: 0.05,
					destination_ids: [dest.destinationId],
				}
				const tiered: AlertRuleProps = {
					...common,
					thresholds: [
						{ ...critical, destination_ids: [], escalation_chain_id: chain.chainId },
						warning,
					],
				}
				const rule = yield* rules.reconcile({ ...resource("errors"), news: tiered })
				expect(rule.configuration?.thresholds).toMatchObject([
					warning,
					{ escalation_chain_id: chain.chainId },
				])
				expect((yield* Effect.flip(chains.delete(tracked)))._tag).toBe(
					"@maple/http/errors/EscalationChainInUseError",
				)
				const unpaged: AlertRuleProps = { ...common, thresholds: [warning, critical] }
				const cleared = yield* rules.reconcile({
					...resource("errors"),
					news: unpaged,
					output: rule,
					olds: tiered,
				})
				expect(cleared.configuration?.thresholds).toMatchObject([
					warning,
					{ escalation_chain_id: null },
				])
				const paged = yield* rules.reconcile({
					...resource("errors"),
					news: tiered,
					output: cleared,
					olds: unpaged,
				})
				const flat = {
					...common,
					severity: critical.severity,
					threshold: critical.value,
					destination_ids: critical.destination_ids,
				}
				const simple = yield* rules.reconcile({
					...resource("errors"),
					news: flat,
					output: paged,
					olds: tiered,
				})
				expect(yield* api.get(`/v2/alerts/rules/${rule.ruleId}`)).toMatchObject({
					thresholds: [{ ...critical, escalation_chain_id: null }],
				})
				yield* chains.delete(tracked)
				yield* chains.delete(tracked)
				yield* schedules.delete({ ...resource("rotation"), output: updated, olds: weekly })
				yield* rules.delete({ ...resource("errors"), output: simple, olds: flat })
				yield* destinations.delete({ ...resource("hook"), output: dest, olds: hook })
			}).pipe(
				Effect.provide(harness.providerLayers(key.secret)),
				Effect.ensuring(Effect.promise(harness.dispose)),
			),
		)
	})

	it("creates an API key with a one-time secret, preserves it, rolls, and revokes", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const layers = harness.providerLayers(key.secret)

		await Effect.runPromise(
			Effect.gen(function* () {
				const provider = yield* ApiKey.Provider

				const created = yield* provider.reconcile({
					id: "ci",
					fqn: "ci",
					instanceId: "i-1",
					news: { name: "ci-pipeline", scopes: ["dashboards:write"] },
					olds: undefined,
					output: undefined,
					session,
					bindings: [],
				})
				expect(created.keyId).toMatch(/^key_/)
				expect(Redacted.value(created.secret)).toMatch(/^maple_ak_/)

				// Steady state preserves the secret (the API never returns it again).
				const steady = yield* provider.reconcile({
					id: "ci",
					fqn: "ci",
					instanceId: "i-1",
					news: { name: "ci-pipeline", scopes: ["dashboards:write"] },
					olds: { name: "ci-pipeline", scopes: ["dashboards:write"] },
					output: created,
					session,
					bindings: [],
				})
				expect(steady.keyId).toBe(created.keyId)
				expect(Redacted.value(steady.secret)).toBe(Redacted.value(created.secret))

				// Rotate bump → roll: new id + secret, same name.
				const rolled = yield* provider.reconcile({
					id: "ci",
					fqn: "ci",
					instanceId: "i-1",
					news: { name: "ci-pipeline", scopes: ["dashboards:write"], rotate: 1 },
					olds: { name: "ci-pipeline", scopes: ["dashboards:write"] },
					output: steady,
					session,
					bindings: [],
				})
				expect(rolled.keyId).not.toBe(created.keyId)
				expect(Redacted.value(rolled.secret)).not.toBe(Redacted.value(created.secret))
				expect(rolled.name).toBe("ci-pipeline")

				// Revoke; read reports it gone.
				yield* provider.delete({
					id: "ci",
					fqn: "ci",
					instanceId: "i-1",
					olds: { name: "ci-pipeline", scopes: ["dashboards:write"], rotate: 1 },
					output: rolled,
					session,
					bindings: [],
				})
				const gone = yield* provider.read!({
					id: "ci",
					fqn: "ci",
					instanceId: "i-1",
					olds: { name: "ci-pipeline", scopes: ["dashboards:write"], rotate: 1 },
					output: rolled,
				})
				expect(gone).toBeUndefined()
			}).pipe(Effect.provide(layers)) as Effect.Effect<void>,
		)
		await harness.dispose()
	})
})
