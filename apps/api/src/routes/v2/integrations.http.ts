import { HttpServerRequest } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import type {
	PlanetScaleIntegrationStatus,
	PlanetScaleQueryInsightsResponse,
	SelfDescribingHttpError,
} from "@maple/domain/http"
import { CurrentTenant, PlanetScaleFeaturesRequest, PlanetScaleMetricsTokenRequest } from "@maple/domain/http"
import type { PlanetScaleDatabaseRow } from "@maple/db/tables"
import type {
	V2PlanetScaleConnectResponse,
	V2PlanetScaleDatabase,
	V2PlanetScaleDatabaseList,
	V2PlanetScaleDisconnectResponse,
	V2PlanetScaleIntegration,
	V2PlanetScaleOrganizationList,
	V2PlanetScaleWebhookConfig,
} from "@maple/domain/http/v2"
import {
	MapleApiV2,
	V2PlanetScaleEventList,
	V2PlanetScaleQueryInsightList,
	isoTimestamp,
	isoTimestampOrNull,
	V2CallbackHostUnavailable,
	V2InsufficientPermissions,
	V2TimeRangeInvalid,
} from "@maple/domain/http/v2"
import { Array as Arr, Effect, Option, String as Str } from "effect"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
import * as Policy from "@maple/domain/policy"
import { Env } from "@maple/backend/platform/Env"
import {
	type AppOriginsConfig,
	isProductAppOrigin,
	OAuthStatePrefix,
	oauthStatePrefixOf,
	productOfRequestOrigin,
} from "@maple/backend/platform/app-origins"
import type { Products } from "@maple/domain/product"
import { EdgeCacheService } from "@maple/cache"
import {
	PLANETSCALE_CALLBACK_PATH,
	PlanetScaleOAuthService,
} from "@maple/backend/services/auth/PlanetScaleOAuthService"
import { PlanetScaleConnectionService } from "@maple/backend/services/integrations/PlanetScaleConnectionService"
import { PlanetScaleService } from "@maple/backend/services/integrations/PlanetScaleService"
import { requirePerson } from "./require-person"

/**
 * Best-effort origin of the incoming request. `x-forwarded-*` is client-supplied
 * on any path that does not strip it, so the result is NOT trusted on its own —
 * every security-relevant use must gate it through {@link isTrustedCallbackOrigin}.
 */
export const resolveRequestOrigin = (req: HttpServerRequest.HttpServerRequest): string => {
	const headers = req.headers as Record<string, string | undefined>
	const forwardedHost = headers["x-forwarded-host"]
	const forwardedProto = headers["x-forwarded-proto"]
	const host = forwardedHost ?? headers.host
	if (host) {
		const proto =
			forwardedProto ??
			(Str.startsWith("localhost")(host) || Str.startsWith("127.")(host) ? "http" : "https")
		return `${proto}://${host}`
	}
	return Option.match(Option.liftThrowable(() => new URL(req.url))(), {
		onNone: () => "",
		onSome: (parsed) => `${parsed.protocol}//${parsed.host}`,
	})
}

const parseUrl = (url: string): Option.Option<URL> => Option.liftThrowable(() => new URL(url))()

const isLocalHostname = (hostname: string) =>
	hostname === "localhost" ||
	Str.endsWith(".localhost")(hostname) ||
	Str.startsWith("127.")(hostname) ||
	hostname === "[::1]"

/** The deploy's own origins, from Env; never from request headers. */
export interface CallbackOriginConfig {
	readonly MAPLE_APP_BASE_URL: string
	readonly MAPLE_API_BASE_URL: string
	/** `production`, `pr-<n>` or `development`. */
	readonly MAPLE_ENVIRONMENT: string
	/** Products besides Maple; each one's app origin is trusted like Maple's. */
	readonly products: Products
}

/**
 * Whether an origin may be used as an OAuth callback origin. The callback is persisted
 * and replayed as `redirect_uri`, and `resolveRequestOrigin` reads client-set headers, so
 * only an explicit allow list passes:
 *
 *   - the configured app and API origins (scheme, host and port all match);
 *   - each configured product's app origin (`MAPLE_PRODUCTS`), exactly;
 *   - on a PR preview (`pr-<n>`), that PR's own `app-pr-<n>` / `api-pr-<n>.maple.dev`;
 *   - in development with a local app origin, local hosts (`*.localhost`, loopback).
 */
export const isTrustedCallbackOrigin = (origin: string, config: CallbackOriginConfig): boolean => {
	const parsed = parseUrl(origin)
	if (Option.isNone(parsed)) return false
	const candidate = parsed.value
	if (candidate.protocol !== "https:" && candidate.protocol !== "http:") return false
	const configured = Arr.flatMap([config.MAPLE_APP_BASE_URL, config.MAPLE_API_BASE_URL], (url) =>
		Option.toArray(parseUrl(url)),
	)
	if (Arr.some(configured, (url) => url.origin === candidate.origin)) return true
	if (isProductAppOrigin(candidate.origin, config)) return true
	const pr = /^pr-(\d+)$/.exec(config.MAPLE_ENVIRONMENT)
	if (pr !== null) {
		return [`https://app-pr-${pr[1]}.maple.dev`, `https://api-pr-${pr[1]}.maple.dev`].includes(
			candidate.origin,
		)
	}
	const appIsLocal = Arr.some(configured, (url) => isLocalHostname(url.hostname))
	return (
		config.MAPLE_ENVIRONMENT === "development" &&
		appIsLocal &&
		isLocalHostname(Str.toLowerCase(candidate.hostname))
	)
}

/**
 * The OAuth state prefix for a connect flow whose request came from `origin` (the browser's
 * `Origin` header, carried through the app's API proxy). Only a product's exact app origin marks
 * it; the marker just picks which of the deploy's own dashboards the callback returns to.
 */
export const dashboardStatePrefix = (origin: string | undefined, config: AppOriginsConfig): string =>
	oauthStatePrefixOf(productOfRequestOrigin(origin, config))

/** Runs a connect flow's start so the state it mints says which dashboard started it. */
export const startedFromDashboard =
	(config: AppOriginsConfig) =>
	<A, E, R>(start: Effect.Effect<A, E, R>) =>
		Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			const prefix = dashboardStatePrefix(request.headers.origin, config)
			return yield* Effect.provideService(start, OAuthStatePrefix, prefix)
		})

const toPlanetScaleStatus = (status: PlanetScaleIntegrationStatus): V2PlanetScaleIntegration => ({
	object: "planetscale_integration",
	connected: status.connected,
	pending_org_selection: status.pendingOrgSelection,
	organization: status.organization,
	connected_by_user_id: status.connectedByUserId,
	detected_permissions: status.detectedPermissions,
	metrics_auth: status.metricsAuth,
	api_metrics:
		status.apiMetrics === null
			? null
			: {
					last_polled_at: isoTimestampOrNull(status.apiMetrics.lastPolledAt),
					last_error: status.apiMetrics.lastError,
				},
	scrape_target:
		status.scrapeTarget === null
			? null
			: {
					id: status.scrapeTarget.id,
					object: "planetscale_integration.scrape_target",
					enabled: status.scrapeTarget.enabled,
					scrape_interval_seconds: status.scrapeTarget.scrapeIntervalSeconds,
					include_branches: status.scrapeTarget.includeBranches,
					exclude_branches: status.scrapeTarget.excludeBranches,
					last_scrape_at: isoTimestampOrNull(status.scrapeTarget.lastScrapeAt),
					last_scrape_error: status.scrapeTarget.lastScrapeError,
				},
	metrics_enabled: status.metricsEnabled,
	events_enabled: status.eventsEnabled,
	webhooks:
		status.webhooks === null
			? null
			: {
					state: status.webhooks.state,
					registered_databases: status.webhooks.registeredDatabases,
					databases: status.webhooks.databases,
					last_error: status.webhooks.lastError,
				},
	last_inventory_at: isoTimestampOrNull(status.lastInventoryAt),
	last_inventory_error: status.lastInventoryError,
	revoked_at: isoTimestampOrNull(status.revokedAt),
	expires_at: isoTimestampOrNull(status.expiresAt),
})

const toPlanetScaleDatabase = (row: PlanetScaleDatabaseRow): V2PlanetScaleDatabase => ({
	id: row.databaseId,
	object: "planetscale_integration.database",
	name: row.name,
	kind: row.kind,
	state: row.state,
	region: row.region,
	plan: row.plan,
	branches: Arr.map(row.branchesJson ?? [], (branch) => ({
		id: branch.id,
		name: branch.name,
		production: branch.production,
		ready: branch.ready,
	})),
})

const toQueryInsightList = (response: PlanetScaleQueryInsightsResponse): V2PlanetScaleQueryInsightList => ({
	object: "planetscale_integration.query_insight_list",
	branch: response.branch,
	data: Arr.map(response.rows, (row) => ({
		object: "planetscale_integration.query_insight" as const,
		fingerprint: row.fingerprint,
		normalized_sql: row.normalizedSql,
		statement_type: row.statementType,
		query_count: row.queryCount,
		error_count: row.errorCount,
		total_duration_millis: row.totalDurationMillis,
		time_per_query_millis: row.timePerQueryMillis,
		p50_latency_millis: row.p50LatencyMillis,
		p99_latency_millis: row.p99LatencyMillis,
		rows_read_per_query: row.rowsReadPerQuery,
		rows_returned_per_query: row.rowsReturnedPerQuery,
		last_run_at: isoTimestampOrNull(row.lastRunAt),
	})),
	unavailable_reason: response.unavailableReason,
})

const tapHttpErrors =
	(context: string) =>
	<A, Error extends SelfDescribingHttpError, R>(effect: Effect.Effect<A, Error, R>) =>
		effect.pipe(
			Effect.tapError((error) => Effect.logError(context, { tag: error._tag, message: error.message })),
		)

/**
 * Minute-aligned window, so panel refreshes inside the cache TTL share an entry.
 * Also the only place the ISO-8601 wire format meets the epoch-ms the services
 * speak. Rejects an inverted window before any of that.
 */
const resolveWindow = (startTime: string, endTime: string) => {
	const startMs = new Date(startTime).getTime()
	const endMs = new Date(endTime).getTime()
	if (endMs <= startMs) {
		return Effect.fail(
			V2TimeRangeInvalid.make("end_time must be after start_time", { param: "end_time" }),
		)
	}
	const MINUTE = 60_000
	const alignedStart = Math.floor(startMs / MINUTE) * MINUTE
	return Effect.succeed({
		startMs: alignedStart,
		endMs: Math.max(Math.ceil(endMs / MINUTE) * MINUTE, alignedStart + MINUTE),
	})
}

export const HttpV2PlanetScaleIntegrationsLive = HttpApiBuilder.group(
	MapleApiV2,
	"planetscaleIntegration",
	(handlers) =>
		Effect.gen(function* () {
			const planetscale = yield* PlanetScaleConnectionService
			const planetscaleOAuth = yield* PlanetScaleOAuthService
			const inventory = yield* PlanetScaleService
			const edgeCache = yield* EdgeCacheService
			const env = yield* Env

			return (
				handlers
					.handle("status", () =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							const status = yield* planetscale
								.getStatus(tenant.orgId)
								.pipe(tapHttpErrors("PlanetScale status failed"))
							return toPlanetScaleStatus(status)
						}),
					)
					.handle("connect", ({ payload }) =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							yield* Policy.check(tenant.permissions, "integrations:manage", (denial) =>
								V2InsufficientPermissions.make(denial.message),
							)
							// The OAuth state is bound to `tenant.userId`, who must be the one finishing it.
							yield* requirePerson
							const req = yield* HttpServerRequest.HttpServerRequest
							const origin = resolveRequestOrigin(req)
							// v1 skipped this check. The callback URL is persisted as
							// `oauth_auth_states.redirectUri` and replayed as `redirect_uri` in
							// the token exchange, and `resolveRequestOrigin` reads the
							// client-settable `x-forwarded-host` — so an untrusted origin mints
							// an authorize URL pointing at a host the caller controls.
							if (!isTrustedCallbackOrigin(origin, env)) {
								yield* Effect.logError(
									"Rejected PlanetScale connect: untrusted callback origin",
									{
										origin,
									},
								)
								return yield* V2CallbackHostUnavailable.make(
									"PlanetScale connections are not available from this host",
								)
							}
							const result = yield* planetscaleOAuth
								.startConnect(tenant.orgId, tenant.userId, {
									callbackUrl: `${origin}${PLANETSCALE_CALLBACK_PATH}`,
									...(payload.return_to === undefined
										? undefined
										: { returnTo: payload.return_to }),
								})
								.pipe(startedFromDashboard(env), tapHttpErrors("PlanetScale connect failed"))
							yield* recordHttpAudit("planetscale_integration.connect_started")
							return {
								object: "planetscale_integration.connect" as const,
								redirect_url: result.redirectUrl,
								state: result.state,
							} satisfies V2PlanetScaleConnectResponse
						}),
					)
					.handle("organizations", () =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							// Gated like `select_organization`: this drives the org picker
							// while the connection is pending, and both need integrations:manage.
							yield* Policy.check(tenant.permissions, "integrations:manage", (denial) =>
								V2InsufficientPermissions.make(denial.message),
							)
							const organizations = yield* planetscaleOAuth
								.listOrganizations(tenant.orgId)
								.pipe(tapHttpErrors("PlanetScale organization list failed"))
							return {
								object: "planetscale_integration.organization_list" as const,
								organizations: Arr.map(organizations, (org) => ({
									id: org.id,
									name: org.name,
								})),
							} satisfies V2PlanetScaleOrganizationList
						}),
					)
					.handle("selectOrganization", ({ payload }) =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							yield* Policy.check(tenant.permissions, "integrations:manage", (denial) =>
								V2InsufficientPermissions.make(denial.message),
							)
							const status = yield* planetscale
								.finalizeOrgSelection(tenant.orgId, {
									organization: payload.organization,
									...(payload.include_branches === undefined
										? undefined
										: { includeBranches: payload.include_branches }),
									...(payload.exclude_branches === undefined
										? undefined
										: { excludeBranches: payload.exclude_branches }),
								})
								.pipe(tapHttpErrors("PlanetScale organization selection failed"))
							yield* recordHttpAudit("planetscale_integration.organization_selected", {
								metadata: {
									organization: payload.organization,
									include_branches: payload.include_branches,
									exclude_branches: payload.exclude_branches,
								},
							})
							return toPlanetScaleStatus(status)
						}),
					)
					.handle("setMetricsToken", ({ payload }) =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							yield* Policy.check(tenant.permissions, "integrations:manage", (denial) =>
								V2InsufficientPermissions.make(denial.message),
							)
							const status = yield* planetscale
								.setMetricsToken(
									tenant.orgId,
									new PlanetScaleMetricsTokenRequest({
										tokenId: payload.token_id,
										tokenSecret: payload.token_secret,
									}),
								)
								.pipe(tapHttpErrors("PlanetScale metrics token update failed"))
							// The token id names which credential was installed; its secret
							// is write-only and never reaches an audit row.
							yield* recordHttpAudit("planetscale_integration.metrics_token_set", {
								metadata: { token_id: payload.token_id },
							})
							return toPlanetScaleStatus(status)
						}),
					)
					.handle("updateFeatures", ({ payload }) =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							yield* Policy.check(tenant.permissions, "integrations:manage", (denial) =>
								V2InsufficientPermissions.make(denial.message),
							)
							const status = yield* planetscale
								.setFeatures(
									tenant.orgId,
									new PlanetScaleFeaturesRequest({
										...(payload.metrics_enabled !== undefined && {
											metricsEnabled: payload.metrics_enabled,
										}),
										...(payload.events_enabled !== undefined && {
											eventsEnabled: payload.events_enabled,
										}),
									}),
								)
								.pipe(tapHttpErrors("PlanetScale feature update failed"))
							yield* recordHttpAudit("planetscale_integration.features_updated", {
								metadata: {
									metrics_enabled: status.metricsEnabled,
									events_enabled: status.eventsEnabled,
								},
							})
							return toPlanetScaleStatus(status)
						}),
					)
					.handle("disconnect", () =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							yield* Policy.check(tenant.permissions, "integrations:manage", (denial) =>
								V2InsufficientPermissions.make(denial.message),
							)
							yield* planetscale
								.disconnect(tenant.orgId)
								.pipe(tapHttpErrors("PlanetScale disconnect failed"))
							yield* recordHttpAudit("planetscale_integration.disconnected")
							return {
								object: "planetscale_integration" as const,
								connected: false as const,
							} satisfies V2PlanetScaleDisconnectResponse
						}),
					)
					// No admin gate — any org member may read the inventory (the service map
					// needs it to brand database nodes).
					.handle("databases", () =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							const [rows, connection] = yield* Effect.all([
								inventory.listDatabases(tenant.orgId),
								planetscale.loadConnection(tenant.orgId),
							]).pipe(tapHttpErrors("PlanetScale database list failed"))
							return {
								object: "planetscale_integration.database_list" as const,
								databases: Arr.map(rows, toPlanetScaleDatabase),
								last_inventory_at: isoTimestampOrNull(connection?.lastInventoryAt ?? null),
							} satisfies V2PlanetScaleDatabaseList
						}),
					)
					.handle("webhookConfig", () =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							// The response carries the webhook HMAC secret: integrations:manage here, and
							// `requiredScopeForRoute` asks a scoped key for write on this GET.
							yield* Policy.check(tenant.permissions, "integrations:manage", (denial) =>
								V2InsufficientPermissions.make(denial.message),
							)
							const config = yield* planetscale
								.webhookConfig(tenant.orgId)
								.pipe(tapHttpErrors("PlanetScale webhook config failed"))
							// The secret itself stays out of the entry: it records that it was handed out.
							if (config.secret !== null) {
								yield* recordHttpAudit("planetscale_integration.webhook_secret_read")
							}
							return {
								object: "planetscale_integration.webhook_config" as const,
								configured: config.configured,
								// Still a `/api/…` URL: the receiver is a provider-facing raw
								// route, and this exact path is already registered in customers'
								// PlanetScale webhook settings.
								url:
									config.path === null
										? null
										: `${Str.replace(/\/+$/, "")(env.MAPLE_API_BASE_URL)}${config.path}`,
								secret: config.secret,
							} satisfies V2PlanetScaleWebhookConfig
						}),
					)
					.handle("queryInsights", ({ payload }) =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							const { startMs, endMs } = yield* resolveWindow(
								payload.start_time,
								payload.end_time,
							)
							const limit = Math.min(Math.max(Math.floor(payload.limit ?? 10), 1), 25)
							const cached = yield* edgeCache.getOrCompute(
								{
									// `-v2` because the cached value is the v2 wire shape now; a
									// v1-shaped entry would fail to decode (a miss, so harmless,
									// but the split keeps both readable during the rollout).
									bucket: "ps-query-insights-v2",
									key: `${tenant.orgId}:${payload.database}:${payload.branch ?? ""}:${startMs}:${endMs}:${limit}`,
									ttlSeconds: 60,
									schema: V2PlanetScaleQueryInsightList,
								},
								inventory
									.queryInsights(tenant.orgId, {
										database: payload.database,
										branch: payload.branch,
										startTime: startMs,
										endTime: endMs,
										limit,
									})
									.pipe(
										Effect.map(toQueryInsightList),
										tapHttpErrors("PlanetScale query insights failed"),
									),
							)
							return cached.value
						}),
					)
					// No admin gate — the timeline is the same class of read as the inventory.
					.handle("events", ({ payload }) =>
						Effect.gen(function* () {
							const tenant = yield* CurrentTenant.Context
							const { startMs, endMs } = yield* resolveWindow(
								payload.start_time,
								payload.end_time,
							)
							const limit = Math.min(Math.max(Math.floor(payload.limit ?? 100), 1), 500)
							const categories = payload.categories ?? []
							const cached = yield* edgeCache.getOrCompute(
								{
									bucket: "ps-events-v2",
									key: `${tenant.orgId}:${payload.database ?? ""}:${payload.branch ?? ""}:${startMs}:${endMs}:${Arr.join(categories, ",")}:${limit}:${payload.cursor ?? ""}`,
									// Shorter than query-insights' 60s: a deploy marker landing a
									// minute after the deploy is the visible failure mode here.
									ttlSeconds: 30,
									schema: V2PlanetScaleEventList,
								},
								inventory
									.listEvents(tenant.orgId, {
										database: payload.database,
										branch: payload.branch,
										startTime: startMs,
										endTime: endMs,
										categories: categories.length > 0 ? categories : undefined,
										limit,
										cursor: payload.cursor,
									})
									.pipe(
										Effect.map(({ events, nextCursor }) => ({
											object: "planetscale_integration.event_list" as const,
											data: Arr.map(events, (row) => ({
												id: row.id,
												object: "planetscale_integration.event" as const,
												database_name: row.databaseName,
												branch_name: row.branchName,
												category: row.category,
												event_type: row.eventType,
												state: row.state,
												external_id: row.externalId,
												title: row.title,
												source: row.source,
												actor_login: row.actorLogin,
												url: row.url,
												occurred_at: isoTimestamp(row.occurredAt),
											})),
											next_cursor: nextCursor,
										})),
										tapHttpErrors("PlanetScale event list failed"),
									),
							)
							return cached.value
						}),
					)
			)
		}),
)
