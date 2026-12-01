import * as Policy from "@maple/domain/policy"
// Shared fixtures for the AlertsService suites, split across files so CI can shard them.
// BOUNDARY-FILE: Test doubles preserve opaque values so the consuming boundary can be exercised.
import { LiveActivitiesService } from "@maple/backend/services/push/LiveActivitiesService"
import { MobileDevicesService } from "@maple/backend/services/push/MobileDevicesService"
import { ApnsClient } from "@maple/backend/platform/Apns"
import {
	MobilePushService,
	type IncidentPushEvent,
	type MemberPagePush,
} from "@maple/backend/services/push/MobilePushService"
import { OrgMembershipService } from "@maple/backend/services/auth/OrgMembershipService"
import { ChatAlertPoster } from "./ChatAlertPoster"
import {
	Cause,
	Clock,
	ConfigProvider,
	Effect,
	Exit,
	Layer,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { FetchHttpClient } from "effect/http"
import {
	AlertRecipientSelectionError,
	type AlertDestinationId,
	AlertRuleUpsertRequest,
	OrgId,
	RoleName,
	UserId,
	WebhookAlertDestinationConfig,
} from "@maple/domain/http"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { AlertRuntime, type AlertRuntimeApi, AlertsService, type AlertsServiceApi } from "./AlertsService"
import { AlertDestinationsService, type AlertDestinationsServiceApi } from "./AlertDestinationsService"
import { AlertReadModelsService, type AlertReadModelsServiceApi } from "./AlertReadModelsService"
import { AlertSilencesService } from "./AlertSilencesService"
import { AlertMaintenanceWindowsService } from "./AlertMaintenanceWindowsService"
import { AlertRulesService, type AlertRulesServiceApi } from "./AlertRulesService"
import { SloAlertSource } from "@maple/backend/services/slos/SloAlertSource"
import { AuditTrailService } from "@maple/backend/services/audit-trail/AuditTrailService"
import { CostBudgetSource } from "@maple/backend/services/cost/CostBudgetSource"
import { UptimeAlertSource } from "@maple/backend/services/uptime/UptimeAlertSource"
import { AnomalyAlertSource } from "@maple/backend/services/alerts/anomaly/AnomalyAlertSource"
import { BucketCacheService } from "@maple/query-engine/caching"
import { EdgeCacheService } from "@maple/cache"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import { CacheBackendLive } from "@maple/backend/platform/CacheBackendLive"
import { Env } from "@maple/backend/platform/Env"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import { LinearOAuthService } from "@maple/backend/services/auth/LinearOAuthService"
import { LinearIssueTracker } from "./LinearIssueTracker"
import { EmailService } from "@maple/backend/platform/EmailService"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { OrgMembersService, type OrgMember } from "@maple/backend/services/org/OrgMembersService"
import { AlertMemberNotifier } from "./AlertMemberNotifier"
import { QueryEngineService } from "@maple/backend/services/warehouse/QueryEngineService"
import { executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { InvestigationService } from "@maple/backend/services/errors/InvestigationService"
import {
	type CapabilityCompile,
	type CompiledQueryError,
	type CompiledQueryInput,
	compiledQueryOf,
	type ExecutionTenant,
	type SqlQueryOptions,
	type WarehouseCompiledQueryError,
} from "@maple/query-engine/execution"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { ChatSessions, type ChatSessionsApi } from "@maple/backend/platform/bindings"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { SloReadService } from "@maple/backend/services/slos/SloReadService"

export const getError = <A, E>(exit: Exit.Exit<A, E>): unknown => {
	if (!Exit.isFailure(exit)) return undefined

	const failure = Option.getOrUndefined(Exit.findErrorOption(exit))
	if (failure !== undefined) return failure

	return Cause.squash(exit.cause)
}

const makeConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "https://maple-managed.tinybird.co",
			TINYBIRD_TOKEN: "managed-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
			MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
			MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
			LINEAR_OAUTH_CLIENT_ID: "lin-client-id",
			LINEAR_OAUTH_CLIENT_SECRET: "lin-client-secret",
		}),
	)

export const emptyWarehouseRows: ReadonlyArray<Record<string, unknown>> = []

/**
 * A complete `traces.timeseries` row.
 *
 * The queries derive their row schema from the SELECT now, so `decodeRows`
 * rejects a partial fixture instead of handing it through — which is the point:
 * every one of these fixtures was missing `bucket`, `groupName`, `spanCount`
 * and `estimatedSpanCount`, and none of them would have noticed the warehouse
 * dropping one.
 */
export const tracesRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
	// The sample-count columns follow `count` unless a caller says otherwise:
	// `minimumSampleCount` reads them, so leaving them at 0 makes every rule
	// evaluate as "not enough data" no matter what the metric says.
	const count = overrides.count ?? 0
	return {
		// At the test clock, not a fixed calendar date: the evaluation window ends
		// at "now", so a bucket outside it reduces to no data and nothing fires.
		bucket: Str.slice(0, 19)(Str.replace("T", " ")(new Date(DEFAULT_CLOCK_EPOCH_MS).toISOString())),
		groupName: "all",
		count: 0,
		spanCount: count,
		estimatedSpanCount: count,
		avgDuration: 0,
		p50Duration: 0,
		p95Duration: 0,
		p99Duration: 0,
		errorRate: 0,
		satisfiedCount: 0,
		toleratingCount: 0,
		apdexScore: 1,
		...overrides,
	}
}

// Both compiled-query forms decode stubbed rows; the capability-aware form compiles
// against baseline capabilities, as the real executor does without a probe.
const resolveStubCompiled = <T>(compiled: CompiledQueryInput<T> | CapabilityCompile<T>) =>
	typeof compiled === "function"
		? Effect.runSync(Effect.orDie(compiled(baselineWarehouseCapabilities())))
		: compiledQueryOf(compiled)

/** A `compiledQuery` stand-in over both overloads that decodes the rows `rowsFor` answers. */
export const stubCompiledQuery = (
	rowsFor: (options: SqlQueryOptions | undefined) => Effect.Effect<ReadonlyArray<Record<string, unknown>>>,
): WarehouseQueryServiceApi["compiledQuery"] => {
	function compiledQuery<T, Routing extends string | undefined>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T, Routing>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, CompiledQueryError<Routing>>
	function compiledQuery<T>(
		tenant: ExecutionTenant,
		compiled: CapabilityCompile<T>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, WarehouseCompiledQueryError>
	function compiledQuery<T>(
		_tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T> | CapabilityCompile<T>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>> {
		return rowsFor(options).pipe(
			Effect.flatMap((rows) => resolveStubCompiled(compiled).decodeRows(rows).pipe(Effect.orDie)),
		)
	}
	return compiledQuery
}

export function makeWarehouseStub(state: {
	tracesAggregateRows?: ReadonlyArray<Record<string, unknown>>
	metricsAggregateRows?: ReadonlyArray<Record<string, unknown>>
	logsAggregateRows?: ReadonlyArray<Record<string, unknown>>
	logsAggregateByServiceRows?: ReadonlyArray<Record<string, unknown>>
	rawQueryRows?: ReadonlyArray<Record<string, unknown>>
	/** Runs before each query answers: lets a test interleave other work mid-evaluation. */
	beforeQuery?: () => Effect.Effect<void>
}): WarehouseQueryServiceApi {
	const succeedRows = (rows: ReadonlyArray<Record<string, unknown>>) =>
		state.beforeQuery === undefined ? Effect.succeed(rows) : Effect.as(state.beforeQuery(), rows)

	// All alert queries now go through sqlQuery (raw SQL via CH query engine).
	// Route the response based on what data is configured in the test state.
	const sqlQueryStub = () => {
		// Return whichever data is configured — tests evaluate one rule type at a time
		if (state.rawQueryRows !== undefined && state.rawQueryRows.length > 0)
			return succeedRows(state.rawQueryRows)
		if (state.logsAggregateByServiceRows !== undefined && state.logsAggregateByServiceRows.length > 0)
			return succeedRows(state.logsAggregateByServiceRows)
		if (state.tracesAggregateRows !== undefined && state.tracesAggregateRows.length > 0)
			return succeedRows(state.tracesAggregateRows)
		if (state.metricsAggregateRows !== undefined && state.metricsAggregateRows.length > 0)
			return succeedRows(state.metricsAggregateRows)
		if (state.logsAggregateRows !== undefined && state.logsAggregateRows.length > 0)
			return succeedRows(state.logsAggregateRows)
		return succeedRows(emptyWarehouseRows)
	}

	const resolve = resolveStubCompiled
	return makeWarehouseServiceStub({
		rawSqlQuery: sqlQueryStub,
		compiledQuery: stubCompiledQuery(sqlQueryStub),
		compiledQueryWithCapabilities: (_tenant, compile) =>
			sqlQueryStub().pipe(
				Effect.flatMap((rows) => resolve(compile).decodeRows(rows).pipe(Effect.orDie)),
			),
		compiledQueryFirst: (_tenant, compiled) =>
			sqlQueryStub().pipe(
				Effect.flatMap((rows) => resolve(compiled).decodeFirstRow(rows).pipe(Effect.orDie)),
			),
		ingest: () => Effect.void,
	})
}

export const defaultTestRuntime: AlertRuntimeApi = {
	// Time is sourced from Effect's Clock, which `it.effect` swaps for TestClock —
	// scheduler-timestamp tests drive it deterministically via TestClock.setTime /
	// TestClock.adjust. Real `fetch`/`Effect.timeout` settle on the live event loop.
	now: Clock.currentTimeMillis,
	makeUuid: () => SecureRandom.uuidV4Unsafe(),
	deliveryTimeoutMs: () => 15_000,
	schedulerTickBudgetMs: () => 25_000,
	schedulerEvalTimeoutMs: () => 15_000,
	// Unpaced, so a tick runs as fast as its evaluations; the pacing tests opt in.
	schedulerSpreadMs: () => 0,
}

export interface TestOverrides extends Partial<AlertRuntimeApi> {
	/** Provided as `FetchHttpClient.Fetch`, so every outbound call goes through it. */
	readonly fetch?: typeof fetch
	/** The investigation agent's port; absent means investigations cannot start. */
	readonly chatSessions?: ChatSessionsApi
	/** Records every incident push instead of sending it through the real push service. */
	readonly pushes?: Array<IncidentPushEvent>
	/** Records every page pushed to a member's phones; `memberPagesFail`: Apple calls their token dead. */
	readonly memberPages?: Array<MemberPagePush>
	readonly memberPagesFail?: boolean
	/** The deployment has no push credentials: a page reports that nothing was tried. */
	readonly memberPagesUnconfigured?: boolean
	/** Read on every page: while `down`, Apple cannot be reached and the send fails. */
	readonly memberPagesApple?: { down: boolean }
}

export const DEFAULT_CLOCK_EPOCH_MS = 1_700_000_000_000

export const stubEmailService = (
	sent?: Array<{ to: string; subject: string; html: string }>,
): (typeof EmailService)["Service"] => ({
	isConfigured: true,
	send: (to, subject, html) =>
		Effect.sync(() => {
			sent?.push({ to, subject, html })
		}),
})

/** Fixed workspace-member directory the OrgMembersService stub resolves against. */
export const TEST_ORG_MEMBERS: ReadonlyArray<OrgMember> = [
	{ userId: "user_ops", email: "ops@acme.test", name: "Ops Team", imageUrl: null },
	{ userId: "user_oncall", email: "oncall@acme.test", name: null, imageUrl: null },
	{ userId: "user_lead", email: "lead@acme.test", name: "Lead", imageUrl: null },
]

export const stubOrgMembersService = (
	members: ReadonlyArray<OrgMember> = TEST_ORG_MEMBERS,
): (typeof OrgMembersService)["Service"] => ({
	listMembers: () => Effect.succeed(members),
	listOrganizationsOf: () => Effect.succeed([]),
	listMemberActivity: () => Effect.succeed([]),
	resolveMembers: (_orgId, userIds) => {
		const byId = new Map(Arr.map(members, (member) => [member.userId, member]))
		const resolved: Array<OrgMember> = []
		const unknown: Array<(typeof userIds)[number]> = []
		for (const userId of userIds) {
			const member = byId.get(userId)
			if (member === undefined) unknown.push(userId)
			else resolved.push(member)
		}
		return unknown.length > 0
			? Effect.fail(
					new AlertRecipientSelectionError({
						message: "Some selected users are not members of this workspace",
						unknownUserIds: unknown,
					}),
				)
			: Effect.succeed(resolved)
	},
})

export const makeLayer = (
	testDb: TestDb,
	warehouseStub: WarehouseQueryServiceApi,
	overrides: TestOverrides = {},
	emailStub?: (typeof EmailService)["Service"],
	chatAlertPoster: Layer.Layer<ChatAlertPoster, never, Database | Env> = ChatAlertPoster.layer,
	members: ReadonlyArray<OrgMember> = TEST_ORG_MEMBERS,
) => {
	const {
		fetch: fetchImpl = globalThis.fetch,
		chatSessions,
		pushes,
		memberPages,
		memberPagesFail,
		memberPagesUnconfigured,
		memberPagesApple,
		...runtimeOverrides
	} = overrides
	const noPushes = { sent: 0, failed: 0, unregistered: 0, skipped: 0 }
	const mobilePushLive =
		pushes === undefined && memberPages === undefined
			? Layer.effect(MobilePushService, MobilePushService.make).pipe(
					Layer.provide(
						Layer.mergeAll(
							ApnsClient.layer,
							MobileDevicesService.layer,
							LiveActivitiesService.layer,
							Layer.mock(OrgMembershipService)({ directory: "none" }),
						),
					),
				)
			: Layer.succeed(MobilePushService, {
					notifyIncident: (event) =>
						Effect.sync(() => pushes?.push(event)).pipe(Effect.as(noPushes)),
					notifyIncidentDigest: () => Effect.succeed(noPushes),
					testPage: () => Effect.succeed({ ...noPushes, configured: true }),
					pageMember: (page) =>
						Effect.sync(() => memberPages?.push(page)).pipe(
							Effect.as({
								...noPushes,
								...(memberPagesApple?.down === true ? { failed: 1 } : undefined),
								sent: memberPagesFail === true || memberPagesApple?.down === true ? 0 : 1,
								unregistered:
									memberPagesFail === true && memberPagesUnconfigured !== true ? 1 : 0,
								configured: memberPagesUnconfigured !== true,
							}),
						),
					refreshWidgets: () => Effect.succeed(noPushes),
				})
	const configLive = makeConfig()
	const envLive = EnvTestLive.pipe(Layer.provide(configLive))
	const databaseLive = testDb.layer
	// Held only so the service can hand an autonomous investigation turn its `submit_diagnosis`
	// tool; no test here starts one. The real layer is cheap — it depends on nothing beyond Env
	// and the database already wired above.
	const investigationsLive = InvestigationService.layer.pipe(
		Layer.provide(Layer.mergeAll(envLive, databaseLive)),
	)
	const warehouseLive = Layer.succeed(WarehouseQueryService, warehouseStub)
	const edgeCacheLive = EdgeCacheService.layer.pipe(Layer.provide(CacheBackendLive))
	const bucketCacheLive = BucketCacheService.layer.pipe(Layer.provide(edgeCacheLive))
	const queryEngineLive = Layer.effect(QueryEngineService, QueryEngineService.make).pipe(
		Layer.provide(warehouseLive),
		Layer.provide(edgeCacheLive),
		Layer.provide(bucketCacheLive),
		Layer.provide(configLive),
	)
	const runtimeLive = Layer.succeed(AlertRuntime, { ...defaultTestRuntime, ...runtimeOverrides })
	const linearOAuthLive = LinearOAuthService.layer.pipe(
		Layer.provide(Layer.mergeAll(envLive, databaseLive)),
	)
	const linearIssuesLive = Layer.effect(LinearIssueTracker, LinearIssueTracker.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(Layer.mergeAll(linearOAuthLive, databaseLive)),
	)
	const emailLive = Layer.succeed(EmailService, emailStub ?? stubEmailService())
	const orgMembersLive = Layer.succeed(OrgMembersService, stubOrgMembersService(members))
	const orgChSettingsLive = OrgClickHouseSettingsService.layer.pipe(
		Layer.provide(Layer.mergeAll(envLive, databaseLive, edgeCacheLive)),
	)
	const alertDestinationsLive = Layer.effect(AlertDestinationsService, AlertDestinationsService.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(chatAlertPoster),
		Layer.provide(
			Layer.mergeAll(
				envLive,
				databaseLive,
				runtimeLive,
				linearOAuthLive,
				linearIssuesLive,
				emailLive,
				orgMembersLive,
			),
		),
	)
	const alertReadModelsLive = Layer.effect(AlertReadModelsService, AlertReadModelsService.make).pipe(
		Layer.provide(Layer.mergeAll(databaseLive, warehouseLive)),
	)
	const alertRulesLive = AlertRulesService.layer.pipe(
		Layer.provide(Layer.mergeAll(databaseLive, runtimeLive)),
	)

	const memberNotifierLive = Layer.effect(AlertMemberNotifier, AlertMemberNotifier.make).pipe(
		Layer.provide(chatAlertPoster),
		Layer.provide(mobilePushLive),
		Layer.provide(Layer.mergeAll(envLive, databaseLive, runtimeLive, emailLive, orgMembersLive)),
	)
	const alertsLive = Layer.effect(AlertsService, AlertsService.make).pipe(
		Layer.provide(InvestigationStarter.layer),
		Layer.provide(memberNotifierLive),
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(chatAlertPoster),
		Layer.provide(mobilePushLive),
		Layer.provide(envLive),
		Layer.provide(databaseLive),
		Layer.provide(queryEngineLive),
		Layer.provide(warehouseLive),
		Layer.provide(runtimeLive),
		Layer.provide(linearIssuesLive),
		Layer.provide(emailLive),
		Layer.provide(orgMembersLive),
		Layer.provide(orgChSettingsLive),
		Layer.provide(investigationsLive),
		Layer.provide(alertReadModelsLive),
		Layer.provide(
			Layer.mergeAll(UptimeAlertSource.layer, AnomalyAlertSource.layer).pipe(
				Layer.provide(databaseLive),
			),
		),
		Layer.provide(
			Layer.effect(SloAlertSource, SloAlertSource.make).pipe(
				Layer.provide(Layer.effect(SloReadService, SloReadService.make)),
				Layer.provide(Layer.mergeAll(databaseLive, warehouseLive)),
			),
		),
		// One `provide` for both: the pipe above is at its twenty-argument limit.
		Layer.provide(
			Layer.mergeAll(
				Layer.effect(AuditTrailService, AuditTrailService.make).pipe(Layer.provide(warehouseLive)),
				Layer.effect(CostBudgetSource, CostBudgetSource.make).pipe(
					Layer.provide(Layer.mergeAll(databaseLive, warehouseLive, queryEngineLive)),
				),
			),
		),
		Layer.provide(chatSessions === undefined ? Layer.empty : Layer.succeed(ChatSessions, chatSessions)),
	)
	const alertSilencesLive = AlertSilencesService.layer.pipe(
		Layer.provide(Layer.mergeAll(databaseLive, runtimeLive)),
	)
	const alertMaintenanceWindowsLive = AlertMaintenanceWindowsService.layer.pipe(
		Layer.provide(Layer.mergeAll(databaseLive, runtimeLive)),
	)
	return Layer.mergeAll(
		alertDestinationsLive,
		alertReadModelsLive,
		alertRulesLive,
		alertSilencesLive,
		alertMaintenanceWindowsLive,
		alertsLive,
	).pipe(Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetchImpl)))
}

/** The alert services a suite drives, read off one value so a test need not yield four. */
export type AlertServices = AlertsServiceApi &
	AlertDestinationsServiceApi &
	AlertRulesServiceApi &
	AlertReadModelsServiceApi

export const alertServices = Effect.gen(function* () {
	const services: AlertServices = {
		...(yield* AlertDestinationsService),
		...(yield* AlertRulesService),
		...(yield* AlertReadModelsService),
		...(yield* AlertsService),
	}
	return services
})

export const asOrgId = Schema.decodeUnknownSync(OrgId)
export const asUserId = Schema.decodeUnknownSync(UserId)
export const asRoleName = Schema.decodeUnknownSync(RoleName)

export const adminGrants = Policy.grantsOf([asRoleName("root")])
export const memberGrants = Policy.grantsOf([asRoleName("org:member")])

export const createWebhookDestination = (
	alerts: AlertServices,
	orgId: ReturnType<typeof asOrgId>,
	userId: ReturnType<typeof asUserId>,
) =>
	alerts.createDestination(
		orgId,
		userId,
		adminGrants,
		new WebhookAlertDestinationConfig({
			type: "webhook",
			name: "Primary webhook",
			enabled: true,
			url: "https://example.com/maple-alerts",
			signingSecret: "webhook-secret",
		}),
	)

export const createErrorRateRule = (
	alerts: AlertServices,
	orgId: ReturnType<typeof asOrgId>,
	userId: ReturnType<typeof asUserId>,
	destinationId: AlertDestinationId,
	// Callers that create SEVERAL rules in one org must vary this: alert_rules
	// carries a unique index on (org_id, name).
	name = "Checkout error rate",
) =>
	alerts.createRule(
		orgId,
		userId,
		adminGrants,
		new AlertRuleUpsertRequest({
			name,
			severity: "critical",
			enabled: true,
			serviceNames: ["checkout"],
			signalType: "error_rate",
			comparator: "gt",
			threshold: 5,
			windowMinutes: 5,
			minimumSampleCount: 10,
			consecutiveBreachesRequired: 2,
			consecutiveHealthyRequired: 2,
			renotifyIntervalMinutes: 30,
			destinationIds: [destinationId],
		}),
	)

export const makeUuidSequence = (...values: string[]): Pick<AlertRuntimeApi, "makeUuid"> => {
	let index = 0
	return {
		makeUuid: () => values[index++] ?? `00000000-0000-4000-8000-${Str.padStart(12, "0")(String(index))}`,
	}
}

/** A query a wrapped warehouse is about to run: its tenant, and its SQL read on demand. */
export interface WarehouseQueryCall {
	readonly method: "rawSqlQuery" | "compiledQuery" | "compiledQueryWithCapabilities" | "compiledQueryFirst"
	readonly tenant: ExecutionTenant
	readonly sql: () => string
}

const compiledSqlOf = <T, Routing extends string | undefined>(
	compiled: CompiledQueryInput<T, Routing> | CapabilityCompile<T>,
): string =>
	typeof compiled === "function"
		? resolveStubCompiled(compiled).sql
		: "sql" in compiled
			? compiled.sql
			: Effect.runSync(Effect.orDie(compiled)).sql

/** `base` with every SQL-running method passed through `around`, typed as the real overloads. */
export const aroundWarehouseQueries = (
	base: WarehouseQueryServiceApi,
	around: <A, E>(call: WarehouseQueryCall, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>,
): WarehouseQueryServiceApi => {
	function compiledQuery<T, Routing extends string | undefined>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T, Routing>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, CompiledQueryError<Routing>>
	function compiledQuery<T>(
		tenant: ExecutionTenant,
		compiled: CapabilityCompile<T>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, WarehouseCompiledQueryError>
	function compiledQuery<T, Routing extends string | undefined>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T, Routing> | CapabilityCompile<T>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, CompiledQueryError<Routing> | WarehouseCompiledQueryError> {
		const call = { method: "compiledQuery" as const, tenant, sql: () => compiledSqlOf(compiled) }
		return typeof compiled === "function"
			? around(call, base.compiledQuery(tenant, compiled, options))
			: around(call, base.compiledQuery(tenant, compiled, options))
	}
	return {
		...base,
		rawSqlQuery: (tenant, sql, options) =>
			around({ method: "rawSqlQuery", tenant, sql: () => sql }, base.rawSqlQuery(tenant, sql, options)),
		compiledQuery,
		compiledQueryWithCapabilities: (tenant, compile, options) =>
			around(
				{ method: "compiledQueryWithCapabilities", tenant, sql: () => compiledSqlOf(compile) },
				base.compiledQueryWithCapabilities(tenant, compile, options),
			),
		compiledQueryFirst: (tenant, compiled, options) =>
			around(
				{ method: "compiledQueryFirst", tenant, sql: () => compiledSqlOf(compiled) },
				base.compiledQueryFirst(tenant, compiled, options),
			),
	}
}

export const okFetch: typeof fetch = async () => new Response("ok", { status: 200 })

export const insertDeliveryEventRow = async (
	db: TestDb,
	row: {
		id: string
		orgId: string
		incidentId: string | null
		ruleId: string
		destinationId: string
		deliveryKey: string
		eventType: string
		attemptNumber: number
		status: string
		scheduledAt: number
		payloadJson: string
		createdAt?: number
		updatedAt?: number
	},
) => {
	await executeSql(
		db,
		`
      insert into alert_delivery_events (
        id,
        org_id,
        incident_id,
        rule_id,
        destination_id,
        delivery_key,
        event_type,
        attempt_number,
        status,
        scheduled_at,
        claimed_at,
        claim_expires_at,
        claimed_by,
        attempted_at,
        provider_message,
        provider_reference,
        response_code,
        error_message,
        payload_json,
        created_at,
        updated_at
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, null, null, null, null, null, null, null, null, $11::jsonb, $12, $13)
    `,
		[
			row.id,
			row.orgId,
			row.incidentId,
			row.ruleId,
			row.destinationId,
			row.deliveryKey,
			row.eventType,
			row.attemptNumber,
			row.status,
			new Date(row.scheduledAt),
			row.payloadJson,
			new Date(row.createdAt ?? row.scheduledAt),
			new Date(row.updatedAt ?? row.scheduledAt),
		],
	)
}
