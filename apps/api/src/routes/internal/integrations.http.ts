import { HttpClient, HttpServerRequest } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import {
	CloudflareDisconnectResponse,
	CloudflareHyperdrivesResponse,
	CloudflarePrimeResponse,
	CloudflareStartConnectResponse,
	CloudflareTopTrafficResponse,
	CloudflareTopTrafficRow,
	CloudflareUsageResponse,
	CurrentTenant,
	GcpResourcesResponse,
	GithubDeleteRepositoryResponse,
	GithubDisconnectResponse,
	GithubIntegrationStatus,
	GithubSetCiTracesResponse,
	GithubSetAuditLogResponse,
	GithubSetAuditCategoriesResponse,
	GithubSetPrReviewResponse,
	GithubSetPrReviewManyResponse,
	GithubPrReviewConfigResponse,
	GithubPrReviewSettingsResponse,
	GithubSetTrackedBranchResponse,
	GithubStartConnectResponse,
	GithubSelectInstallationResponse,
	InfraSurfaceLiteral,
	IntegrationsForbiddenError,
	IntegrationsNotConnectedError,
	IntegrationsUpstreamError,
	LinearDisconnectResponse,
	LinearIntegrationStatus,
	LinearStartConnectResponse,
	LinearTeamsListResponse,
	IntegrationsValidationError,
	MapleInternalApi,
	mergePrReviewConfig,
	OrgId,
	prReviewConfigNeedsAutoApprove,
	prReviewDefaultsNeedAutoApprove,
	RailwayDisconnectResponse,
	FleetDisconnectResponse,
	SearchConsoleAvailableSitesResponse,
	SearchConsoleDisconnectResponse,
	SearchConsoleIntegrationStatus,
	SearchConsolePrimeResponse,
	SearchConsoleSiteStatus,
	SearchConsoleStartConnectResponse,
	SupabaseConnectResponse,
	SupabaseDisconnectResponse,
	VCS_COMMIT_DETAILS_MAX_SHAS,
	VCS_COMMIT_RANGES_MAX,
	VcsCommitDetailResponse,
	VCS_PULL_REQUESTS_DEFAULT_LIMIT,
	VcsCommitDetailsResponse,
	VcsCommitRangeResponse,
	VcsCommitRangesResponse,
	VcsPullRequestsResponse,
	VercelDeploymentsResponse,
	VercelDisconnectResponse,
} from "@maple/domain/http"
import { EdgeCacheService } from "@maple/cache"
import { Number as Num, Effect, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { Env } from "@maple/backend-platform/Env"
import { encodePlainJson } from "@maple/backend-platform/json"
import { readCloudflareApiBaseUrl } from "@maple/backend-integrations/cloudflare/config"
import { graphqlQuery } from "@maple/backend-integrations/CloudflareApi"
import { CloudflareAnalyticsService } from "@maple/backend-integrations/CloudflareAnalyticsService"
import { CloudflareOAuthService } from "@maple/backend-integrations/oauth/CloudflareOAuthService"
import { abrCount } from "@maple/backend-integrations/cloudflare-analytics/mapping"
import {
	decodeTopTrafficResponse,
	toGraphqlTime,
	topTrafficFilterVariables,
	topTrafficQuery,
	type TopTrafficGroupDefinition,
} from "@maple/backend-integrations/cloudflare-analytics/queries"
import { AwsConnectionService } from "@maple/backend-integrations/AwsConnectionService"
import { GcpConnectorService } from "@maple/backend-integrations/GcpConnectorService"
import { PlanetScaleConnectionService } from "@maple/backend-integrations/PlanetScaleConnectionService"
import { makeQueryRunners } from "@maple/backend-core/queries/query-runner"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { FleetConnectionService } from "@maple/backend-security/device-security/FleetConnectionService"
import { RailwayMetricsService } from "@maple/backend-integrations/RailwayMetricsService"
import { VercelIntegrationService } from "@maple/backend-integrations/VercelIntegrationService"
import { SupabaseConnectionService } from "@maple/backend-integrations/SupabaseConnectionService"
import { SupabaseInsightsService } from "@maple/backend-integrations/SupabaseInsightsService"
import { SupabaseLogsService } from "@maple/backend-integrations/SupabaseLogsService"
import {
	SUPABASE_CALLBACK_PATH,
	SupabaseOAuthService,
} from "@maple/backend-integrations/oauth/SupabaseOAuthService"
import { GithubConnectService } from "@maple/backend-vcs/vendor/github/GithubConnectService"
import { VcsCommitService } from "@maple/backend-vcs/VcsCommitService"
import { VcsSourceService } from "@maple/backend-vcs/VcsSourceService"
import { LinearOAuthService } from "@maple/backend-integrations/oauth/LinearOAuthService"
import {
	GOOGLE_CALLBACK_PATH,
	GoogleOAuthService,
} from "@maple/backend-integrations/oauth/GoogleOAuthService"
import {
	SearchConsoleService,
	type SearchConsoleStatus,
} from "@maple/backend-integrations/SearchConsoleService"
import { SearchConsoleImportService } from "@maple/backend-integrations/SearchConsoleImportService"
import * as Policy from "@maple/domain/policy"
import {
	CLOUDFLARE_CALLBACK_PATH,
	GITHUB_CALLBACK_PATH,
	LINEAR_CALLBACK_PATH,
} from "@/routes/integrations-callback.http"
import {
	isTrustedCallbackOrigin,
	resolveRequestOrigin,
	startedFromDashboard,
} from "@/routes/v2/integrations.http"
import { makeOAuthCompleter } from "@/routes/oauth-complete"
import { Queries } from "@maple/backend-core/queries/registry"
import { settleInfraSurfaces } from "./infra-surfaces"

/**
 * How long `cloudflarePrime` spends on the post-connect poll. Long enough for zone discovery plus
 * a first window on an ordinary account; whatever a slow or many-zoned one does not finish resumes
 * on the next cron tick. It is deliberately NOT on the OAuth callback's critical path — see the
 * callback handler.
 */
const CLOUDFLARE_PRIME_TIMEOUT = "20 seconds"
/** Same budget for the Search Console first import; what it does not finish the cron resumes. */
const SEARCH_CONSOLE_PRIME_TIMEOUT = "20 seconds"

const toSearchConsoleStatus = (status: SearchConsoleStatus) =>
	new SearchConsoleIntegrationStatus({
		configured: status.configured,
		connected: status.connection !== null,
		accountEmail: status.connection?.accountEmail ?? null,
		connectedByUserId: status.connection?.connectedByUserId ?? null,
		revoked: status.connection?.revoked ?? false,
		sites: Arr.map(
			status.sites,
			(site) =>
				new SearchConsoleSiteStatus({
					id: site.id,
					siteUrl: site.siteUrl,
					permissionLevel: site.permissionLevel,
					enabled: site.enabled,
					watermarkDate: site.watermarkDate,
					backfillDate: site.backfillDate,
					lastSyncedAt: site.lastSyncedAt,
					lastError: site.lastError,
				}),
		),
	})

const requirePermission = (permissions: Policy.Grants, permission: Policy.Permission) =>
	Policy.check(
		permissions,
		permission,
		(denial) => new IntegrationsForbiddenError({ message: denial.message }),
	)

export const HttpIntegrationsLive = HttpApiBuilder.group(MapleInternalApi, "integrations", (handlers) =>
	Effect.gen(function* () {
		const linear = yield* LinearOAuthService
		const linearStatus = Effect.fn("HttpIntegrations.linearStatus")(function* (orgId: OrgId) {
			const status = yield* linear.getStatus(orgId)
			return status.connected
				? new LinearIntegrationStatus({
						connected: true,
						workspaceName: status.workspaceName,
						connectedByUserId: status.connectedByUserId,
						revoked: status.revoked,
						features: status.features,
					})
				: new LinearIntegrationStatus({
						connected: false,
						workspaceName: null,
						connectedByUserId: null,
						revoked: false,
						features: yield* linear.getFeatures(orgId),
					})
		})
		const google = yield* GoogleOAuthService
		const searchConsole = yield* SearchConsoleService
		const searchConsoleImport = yield* SearchConsoleImportService
		const github = yield* GithubConnectService
		const vcsCommits = yield* VcsCommitService
		const vcsSource = yield* VcsSourceService
		const cloudflare = yield* CloudflareOAuthService
		const cloudflareAnalytics = yield* CloudflareAnalyticsService
		const railway = yield* RailwayMetricsService
		const fleet = yield* FleetConnectionService
		const vercel = yield* VercelIntegrationService
		const supabaseOAuth = yield* SupabaseOAuthService
		const supabase = yield* SupabaseConnectionService
		const supabaseLogs = yield* SupabaseLogsService
		const supabaseInsights = yield* SupabaseInsightsService
		const gcp = yield* GcpConnectorService
		const planetscale = yield* PlanetScaleConnectionService
		const aws = yield* AwsConnectionService
		const { runQuery } = makeQueryRunners({
			warehouse: yield* WarehouseQueryService,
			queryEngine: yield* QueryEngineService,
		})
		const edgeCache = yield* EdgeCacheService
		const env = yield* Env
		const httpClient = yield* HttpClient.HttpClient
		const cloudflareApiBaseUrl = yield* readCloudflareApiBaseUrl
		const completeOAuth = yield* makeOAuthCompleter

		// The callback URL is replayed as `redirect_uri` and its origin comes from a
		// client-settable header, so it must belong to the app's own host family.
		const trustedCallbackUrl = (path: string) =>
			Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const origin = resolveRequestOrigin(request)
				if (!isTrustedCallbackOrigin(origin, env)) {
					return yield* new IntegrationsForbiddenError({
						message: "Integrations cannot be connected from this host",
					})
				}
				return `${origin}${path}`
			})

		return (
			handlers
				// The caller's own session is the proof: a state only redeems for the user who began it.
				.handle("oauthComplete", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* completeOAuth(
							payload,
							{ orgId: tenant.orgId, userId: tenant.userId },
							tenant.permissions,
						)
					}),
				)
				.handle("linearStatus", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* linearStatus(tenant.orgId)
					}),
				)
				.handle("linearFeatures", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						// Like Cloudflare's: switches are set on a connected integration only.
						const current = yield* linear.getStatus(tenant.orgId)
						if (!current.connected) {
							return yield* new IntegrationsNotConnectedError({
								message: "Linear is not connected",
							})
						}
						const features = yield* linear.setFeatures(tenant.orgId, tenant.userId, payload)
						yield* recordHttpAudit("linear_integration.features_updated", {
							metadata: { ...features },
						})
						return yield* linearStatus(tenant.orgId)
					}),
				)
				.handle("linearStart", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const callbackUrl = yield* trustedCallbackUrl(LINEAR_CALLBACK_PATH)
						const result = yield* startedFromDashboard(env)(
							linear.startConnect(tenant.orgId, tenant.userId, {
								callbackUrl,
								...Option.match(Option.fromUndefinedOr(payload.returnTo), {
									onNone: () => undefined,
									onSome: (returnTo) => ({ returnTo }),
								}),
							}),
						)
						return new LinearStartConnectResponse(result)
					}),
				)
				.handle("linearTeams", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// A live read of the workspace, for the alert destination picker: either manager may.
						if (!Policy.can(tenant.permissions, "alerts:manage")) {
							yield* requirePermission(tenant.permissions, "integrations:manage")
						}
						const teams = yield* linear.listTeams(tenant.orgId)
						return new LinearTeamsListResponse({ teams })
					}),
				)
				.handle("linearDisconnect", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const disconnected = yield* linear.disconnect(tenant.orgId)
						return new LinearDisconnectResponse(disconnected)
					}),
				)
				.handle("searchConsoleStatus", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const status = yield* searchConsole.getStatus(tenant.orgId)
						return toSearchConsoleStatus(status)
					}),
				)
				.handle("searchConsoleStart", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const callbackUrl = yield* trustedCallbackUrl(GOOGLE_CALLBACK_PATH)
						const result = yield* startedFromDashboard(env)(
							google.startConnect(tenant.orgId, tenant.userId, {
								callbackUrl,
								...Option.match(Option.fromUndefinedOr(payload.returnTo), {
									onNone: () => undefined,
									onSome: (returnTo) => ({ returnTo }),
								}),
							}),
						)
						return new SearchConsoleStartConnectResponse(result)
					}),
				)
				.handle("searchConsoleSites", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// A live read of every property the Google account holds, for the manager's picker.
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const sites = yield* searchConsole.listAvailableSites(tenant.orgId)
						return new SearchConsoleAvailableSitesResponse({ sites })
					}),
				)
				.handle("searchConsoleSaveSites", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						yield* searchConsole.saveSites(tenant.orgId, payload.siteUrls)
						const status = yield* searchConsole.getStatus(tenant.orgId)
						return toSearchConsoleStatus(status)
					}),
				)
				.handle("searchConsoleDisconnect", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const result = yield* google.disconnect(tenant.orgId)
						return new SearchConsoleDisconnectResponse(result)
					}),
				)
				.handle("searchConsolePrime", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						// Timing out is ordinary: the lease it drops expires and the cron resumes the import.
						const summary = yield* Effect.timeoutOption(
							searchConsoleImport.importOrg(tenant.orgId),
							SEARCH_CONSOLE_PRIME_TIMEOUT,
						)
						return new SearchConsolePrimeResponse({
							connected: Option.match(summary, {
								onNone: () => true,
								onSome: (value) => value.connected,
							}),
							complete: Option.isSome(summary),
						})
					}),
				)
				// The sidebar's boot read: one request instead of the probe plus six statuses.
				.handle("infraSurfaces", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const connected = <E, R>(
							status: Effect.Effect<{ readonly connected: boolean }, E, R>,
						) => Effect.map(status, (value) => value.connected)
						return yield* settleInfraSurfaces({
							surfaces: Effect.map(runQuery(Queries.infraPresence, tenant, payload), (rows) =>
								Arr.flatMap(rows, (row) =>
									Schema.is(InfraSurfaceLiteral)(row.surface) ? [row.surface] : [],
								),
							),
							cloudflare: connected(cloudflareAnalytics.getIntegrationStatus(tenant.orgId)),
							railway: connected(railway.getStatus(tenant.orgId)),
							vercel: connected(vercel.getStatus(tenant.orgId)),
							planetscale: connected(planetscale.getStatus(tenant.orgId)),
							// Google Cloud counts only with metrics on: the page reads metrics, not logs.
							gcp: Effect.map(gcp.status(tenant.orgId), (status) =>
								Arr.some(status.connectors, (connector) => connector.metricsEnabled),
							),
							supabase: connected(supabase.getStatus(tenant.orgId)),
							aws: Effect.map(
								aws.status(tenant.orgId),
								(status) => status.connections.length > 0,
							),
						})
					}),
				)
				.handle("cloudflareStatus", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* cloudflareAnalytics.getIntegrationStatus(tenant.orgId)
					}),
				)
				.handle("cloudflareUsage", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// Two warehouse aggregations per call — 60s edge cache absorbs page-load
						// bursts. The window is server-clocked, so orgId alone keys the entry.
						const cached = yield* edgeCache.getOrCompute(
							{
								bucket: "cf-usage",
								key: tenant.orgId,
								ttlSeconds: 60,
								schema: CloudflareUsageResponse,
							},
							cloudflareAnalytics.getUsage(tenant.orgId),
						)
						return cached.value
					}),
				)
				// No admin gate: any role that reads telemetry may read the inventory (service map needs it).
				// Not connected / never discovered simply reads as an empty config list.
				.handle("cloudflareHyperdrives", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const rows = yield* cloudflareAnalytics.listHyperdriveConfigs(tenant.orgId)
						return new CloudflareHyperdrivesResponse({
							configs: Arr.map(rows, (row) => ({
								id: row.configId,
								name: row.name,
								originHost: row.originHost,
								originPort: row.originPort,
								originScheme: row.originScheme,
								originDatabase: row.originDatabase,
								originUser: row.originUser,
							})),
						})
					}),
				)
				.handle("cloudflareTopTraffic", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						if (payload.endTime <= payload.startTime) {
							return yield* new IntegrationsValidationError({
								message: "endTime must be after startTime",
							})
						}
						const limit = Num.ReducerMin.combine(
							Num.ReducerMax.combine(Math.floor(payload.limit ?? 15), 1),
							50,
						)
						// Cloudflare applies these before ranking, which is the whole point: the live
						// lookup can reach keys the stored per-window top-N folded into "other".
						const filter = {
							...Option.match(Option.fromUndefinedOr(payload.contains), {
								onNone: () => undefined,
								onSome: (contains) => ({ contains: Str.slice(0, 200)(contains) }),
							}),
							...Option.match(Option.fromUndefinedOr(payload.hosts), {
								onNone: () => undefined,
								onSome: (hosts) => ({ hosts }),
							}),
							...Option.match(Option.fromUndefinedOr(payload.countries), {
								onNone: () => undefined,
								onSome: (countries) => ({ countries }),
							}),
							...Option.match(Option.fromUndefinedOr(payload.methods), {
								onNone: () => undefined,
								onSome: (methods) => ({ methods }),
							}),
							...Option.match(Option.fromUndefinedOr(payload.cacheStatuses), {
								onNone: () => undefined,
								onSome: (cacheStatuses) => ({ cacheStatuses }),
							}),
						}
						const filterVariables = topTrafficFilterVariables(filter)
						const isFiltered = Rec.keys(filterVariables).length > 0
						// Minute-align the window so repeated dashboard refreshes within the TTL share
						// a cache entry instead of each minting a unique key. Floor the start but CEIL
						// the end (with a one-minute floor on the width): flooring both would collapse
						// a sub-minute window to zero width and cache the resulting empty result.
						const MINUTE = 60_000
						const startMs = Num.multiply(
							Math.floor(Num.divideUnsafe(payload.startTime, MINUTE)),
							MINUTE,
						)
						const endMs = Num.ReducerMax.combine(
							Num.multiply(Math.ceil(Num.divideUnsafe(payload.endTime, MINUTE)), MINUTE),
							Num.sum(startMs, MINUTE),
						)
						const compute = Effect.gen(function* () {
							// The zone's state row also names the account that owns it, so the token
							// is minted for the right connection when several accounts are connected.
							const zoneRow = yield* cloudflareAnalytics.findHttpZone(
								tenant.orgId,
								payload.zoneName,
							)
							if (zoneRow == null) {
								return yield* new IntegrationsValidationError({
									message: `Unknown Cloudflare zone: ${payload.zoneName}`,
								})
							}
							const zoneId = zoneRow.zoneId
							const { accessToken } = yield* cloudflare.getValidAccessToken(
								tenant.orgId,
								zoneRow.accountId,
							)
							const result = yield* graphqlQuery(
								accessToken,
								{
									query: topTrafficQuery({ dimension: payload.dimension, limit, filter }),
									variables: {
										zoneTags: [zoneId],
										start: toGraphqlTime(startMs),
										end: toGraphqlTime(endMs),
										...filterVariables,
									},
								},
								cloudflareApiBaseUrl,
							).pipe(Effect.provideService(HttpClient.HttpClient, httpClient))
							// GraphQL-level errors here are plan/authz shaped ("dataset not available",
							// window beyond retention) — soft-fail so the card shows an empty state
							// instead of a 5xx toast.
							if (result.errors.length > 0) {
								return new CloudflareTopTrafficResponse({
									rows: [],
									unavailableReason: Str.slice(
										0,
										300,
									)(
										Arr.join(
											Arr.map(result.errors, (error) => error.message),
											"; ",
										),
									),
								})
							}
							const decoded = yield* decodeTopTrafficResponse(result.data).pipe(
								// The card reduces failures to short human copy — keep the real ParseError
								// in the server log so we can see which field of the upstream shape
								// mismatched, matching the OAuth-callback logging pattern above.
								Effect.tapError((error) =>
									Effect.logError("Cloudflare top-traffic response failed to decode", {
										zoneName: payload.zoneName,
										dimension: payload.dimension,
										error: error.message,
									}),
								),
								Effect.mapError(
									() =>
										new IntegrationsUpstreamError({
											message:
												"Cloudflare GraphQL top-traffic response had an unexpected shape",
										}),
								),
							)
							const zone = decoded.viewer.zones?.[0]
							const keyOf = (group: TopTrafficGroupDefinition) =>
								(payload.dimension === "host"
									? group.dimensions.clientRequestHTTPHost
									: group.dimensions.clientRequestPath) ?? "unknown"
							const byKey = new Map<
								string,
								{ requests: number; bytes: number; errors5xx: number }
							>()
							for (const group of zone?.top ?? []) {
								const key = keyOf(group)
								const entry = byKey.get(key) ?? { requests: 0, bytes: 0, errors5xx: 0 }
								entry.requests = Num.sum(
									entry.requests,
									abrCount(group.count, group.avg?.sampleInterval),
								)
								entry.bytes = Num.sum(entry.bytes, group.sum?.edgeResponseBytes ?? 0)
								byKey.set(key, entry)
							}
							for (const group of zone?.errors ?? []) {
								const key = keyOf(group)
								const entry = byKey.get(key) ?? { requests: 0, bytes: 0, errors5xx: 0 }
								entry.errors5xx = Num.sum(
									entry.errors5xx,
									abrCount(group.count, group.avg?.sampleInterval),
								)
								byKey.set(key, entry)
							}
							const rows = Arr.map(
								[...byKey.entries()],
								([key, entry]) =>
									new CloudflareTopTrafficRow({
										key,
										requests: entry.requests,
										bytes: entry.bytes,
										errors5xx: entry.errors5xx,
									}),
							)
								.sort((a, b) => Num.subtract(b.requests, a.requests))
								.slice(0, limit)
							return new CloudflareTopTrafficResponse({ rows, unavailableReason: null })
						})
						// The filter digest MUST be in the key — a filtered/unfiltered collision would
						// serve one user's drill-down as another's overview. Sorted so two equivalent
						// selections share an entry.
						const filterDigest = isFiltered
							? encodePlainJson(
									Rec.fromEntries(
										Arr.map(
											Rec.toEntries(filterVariables).sort(([a], [b]) =>
												Str.localeCompare(b)(a),
											),
											([key, value]) => [
												key,
												typeof value === "string" ? value : [...value].sort(),
											],
										),
									),
								)
							: ""
						const cached = yield* edgeCache.getOrCompute(
							{
								bucket: "cf-top-traffic",
								key: `${tenant.orgId}:${payload.zoneName}:${payload.dimension}:${startMs}:${endMs}:${limit}:${filterDigest}`,
								// Filters explode the key space, so hit rate drops exactly when the
								// upstream budget matters most. An ad-hoc drill-down doesn't need
								// 60s freshness — this endpoint shares the poller's Cloudflare quota.
								ttlSeconds: isFiltered ? 300 : 60,
								schema: CloudflareTopTrafficResponse,
							},
							compute,
						)
						return cached.value
					}),
				)
				.handle("cloudflareStart", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const callbackUrl = yield* trustedCallbackUrl(CLOUDFLARE_CALLBACK_PATH)
						const result = yield* startedFromDashboard(env)(
							cloudflare.startConnect(tenant.orgId, tenant.userId, {
								callbackUrl,
								...Option.match(Option.fromUndefinedOr(payload.returnTo), {
									onNone: () => undefined,
									onSome: (returnTo) => ({ returnTo }),
								}),
							}),
						)
						return new CloudflareStartConnectResponse(result)
					}),
				)
				.handle("cloudflareZoneSettings", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						yield* cloudflareAnalytics.setZoneSettings(tenant.orgId, tenant.userId, payload)
						yield* recordHttpAudit("cloudflare_integration.zones_updated", {
							metadata: {
								accountId: payload.accountId,
								watchNewZones: payload.watchNewZones,
								pausedZoneIds: Arr.map(
									Arr.filter(payload.zones, (zone) => !zone.watched),
									(zone) => zone.zoneId,
								),
							},
						})
						return yield* cloudflareAnalytics.getIntegrationStatus(tenant.orgId)
					}),
				)
				.handle("cloudflareFeatures", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const features = yield* cloudflareAnalytics.setFeatures(
							tenant.orgId,
							tenant.userId,
							payload,
						)
						yield* recordHttpAudit("cloudflare_integration.features_updated", {
							metadata: { ...features },
						})
						return yield* cloudflareAnalytics.getIntegrationStatus(tenant.orgId)
					}),
				)
				.handle("cloudflareDisconnect", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const result = yield* cloudflare.disconnect(tenant.orgId)
						return new CloudflareDisconnectResponse(result)
					}),
				)
				.handle("cloudflarePrime", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						// Discovery (the part that stops the integration looking empty) commits in
						// the first seconds; the rest spends what call budget it has on the newest
						// window. Timing out is an ordinary outcome, not a failure — the cron picks
						// up where this left off, and a lease dropped by the timeout expires.
						const summary = yield* Effect.timeoutOption(
							cloudflareAnalytics.pollOrg(tenant.orgId),
							CLOUDFLARE_PRIME_TIMEOUT,
						)
						// A prime that arrives before the callback committed the grant polls nothing.
						// Reporting that plainly lets the dashboard retry rather than assume it ran.
						return new CloudflarePrimeResponse({
							connected: Option.match(summary, {
								onNone: () => true,
								onSome: (value) => value.skipped !== "not connected",
							}),
							complete: Option.isSome(summary),
						})
					}),
				)
				.handle("railwayStatus", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* railway.getStatus(tenant.orgId)
					}),
				)
				.handle("railwayConnect", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						return yield* railway.connect(tenant.orgId, tenant.userId, payload.token)
					}),
				)
				.handle("railwaySync", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// Spends the org's per-token Railway quota, so it needs integrations:manage like connect.
						yield* requirePermission(tenant.permissions, "integrations:manage")
						return yield* railway.sync(tenant.orgId)
					}),
				)
				.handle("railwayDisconnect", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const disconnected = yield* railway.disconnect(tenant.orgId)
						return new RailwayDisconnectResponse(disconnected)
					}),
				)
				.handle("fleetStatus", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* fleet.getStatus(tenant.orgId)
					}),
				)
				.handle("fleetConnect", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						return yield* fleet.connect(tenant.orgId, tenant.userId, payload)
					}),
				)
				.handle("fleetDisconnect", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						return new FleetDisconnectResponse({
							disconnected: yield* fleet.disconnect(tenant.orgId),
						})
					}),
				)
				// Any member may read the status; every change needs integrations:manage, as for Railway.
				.handle("supabaseStatus", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* supabase.getStatus(tenant.orgId)
					}),
				)
				.handle("supabaseConnect", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const callbackUrl = yield* trustedCallbackUrl(SUPABASE_CALLBACK_PATH)
						const result = yield* startedFromDashboard(env)(
							supabaseOAuth.startConnect(tenant.orgId, tenant.userId, {
								callbackUrl,
								...Option.match(Option.fromUndefinedOr(payload.returnTo), {
									onNone: () => undefined,
									onSome: (returnTo) => ({ returnTo }),
								}),
							}),
						)
						return new SupabaseConnectResponse(result)
					}),
				)
				.handle("supabaseSync", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// Spends the org's Supabase rate limit, so it needs integrations:manage like connect.
						yield* requirePermission(tenant.permissions, "integrations:manage")
						return yield* supabase.sync(tenant.orgId)
					}),
				)
				.handle("supabaseUpdateProject", ({ params, payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						// Drain first: switching a project from drain to polling turns the drain off before polling on.
						const status = yield* supabase.updateProject(
							tenant.orgId,
							tenant.userId,
							params.ref,
							payload,
						)
						if (payload.logsEnabled === undefined) return status
						yield* supabaseLogs.setLogsEnabled(tenant.orgId, params.ref, payload.logsEnabled)
						return yield* supabase.getStatus(tenant.orgId)
					}),
				)
				.handle("supabaseProjectInsights", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* supabaseInsights.getInsights(tenant.orgId, params.ref)
					}),
				)
				.handle("supabaseDisconnect", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const disconnected = yield* supabase.disconnect(tenant.orgId)
						return new SupabaseDisconnectResponse(disconnected)
					}),
				)
				.handle("vercelStatus", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* vercel.getStatus(tenant.orgId)
					}),
				)
				.handle("vercelDiscover", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						return yield* vercel.discover(payload.token, payload.teamId)
					}),
				)
				.handle("vercelConnect", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const status = yield* vercel.connect(tenant.orgId, tenant.userId, payload)
						yield* recordHttpAudit("vercel_integration.connected", {
							metadata: {
								teamId: payload.teamId,
								projectScope: payload.projectScope,
								projectCount: payload.projectIds.length,
								samplingRate: payload.samplingRate,
								logsEnabled: payload.logsEnabled,
								tracesEnabled: payload.tracesEnabled,
								aiGatewayEnabled: status.aiGatewayEnabled,
								speedInsightsEnabled: status.speedInsightsEnabled,
								webAnalyticsEnabled: status.webAnalyticsEnabled,
								auditLogEnabled: status.auditLogEnabled,
							},
						})
						return status
					}),
				)
				.handle("vercelSettings", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const status = yield* vercel.updateSettings(tenant.orgId, payload)
						yield* recordHttpAudit("vercel_integration.updated", {
							metadata: {
								projectScope: status.projectScope,
								projectCount: status.projectIds.length,
								samplingRate: status.samplingRate,
								logsEnabled: status.logsEnabled,
								tracesEnabled: status.tracesEnabled,
								aiGatewayEnabled: status.aiGatewayEnabled,
								speedInsightsEnabled: status.speedInsightsEnabled,
								webAnalyticsEnabled: status.webAnalyticsEnabled,
								auditLogEnabled: status.auditLogEnabled,
							},
						})
						return status
					}),
				)
				.handle("vercelSync", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// Spends the token's per-user Vercel rate limit, so it needs integrations:manage like connect.
						yield* requirePermission(tenant.permissions, "integrations:manage")
						return yield* vercel.sync(tenant.orgId)
					}),
				)
				.handle("vercelDisconnect", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const result = yield* vercel.disconnect(tenant.orgId)
						if (result.disconnected) {
							yield* recordHttpAudit("vercel_integration.disconnected", {
								metadata: { drainsRemoved: result.drainsRemoved },
							})
						}
						return new VercelDisconnectResponse(result)
					}),
				)
				.handle("vercelDeployments", ({ query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return new VercelDeploymentsResponse({
							deployments: yield* vercel.deployments(
								tenant.orgId,
								query.projectId,
								query.limit ?? 20,
								query.target,
							),
						})
					}),
				)
				.handle("gcpResources", ({ query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const resources = yield* gcp.resources(tenant.orgId, query)
						return new GcpResourcesResponse(resources)
					}),
				)
				.handle("githubStatus", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const status = yield* github.getStatus(tenant.orgId)
						return new GithubIntegrationStatus({
							connected: status.connected,
							state: status.state,
							accountLogin: status.accountLogin,
							accountType: status.accountType,
							repositorySelection: status.repositorySelection,
							ciTracesEnabled: status.ciTracesEnabled,
							auditLogEnabled: status.auditLogEnabled,
							auditCategories: status.auditCategories,
							repositoryDiscovery: status.repositoryDiscovery,
							repositories: status.repositories,
						})
					}),
				)
				.handle("githubStart", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const callbackUrl = yield* trustedCallbackUrl(GITHUB_CALLBACK_PATH)
						const result = yield* startedFromDashboard(env)(
							github.startConnect(tenant.orgId, tenant.userId, {
								callbackUrl,
								...Option.match(Option.fromUndefinedOr(payload.returnTo), {
									onNone: () => undefined,
									onSome: (returnTo) => ({ returnTo }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.mode), {
									onNone: () => undefined,
									onSome: (mode) => ({ mode }),
								}),
							}),
						)
						return new GithubStartConnectResponse(result)
					}),
				)
				.handle("githubSelectInstallation", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const selected = yield* github.selectInstallation(
							payload.installationId,
							payload.state,
							{
								orgId: tenant.orgId,
								userId: tenant.userId,
							},
						)
						return new GithubSelectInstallationResponse(selected)
					}),
				)
				.handle("githubDisconnect", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const result = yield* github.disconnect(tenant.orgId)
						return new GithubDisconnectResponse(result)
					}),
				)
				.handle("githubDeleteRepository", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const result = yield* github.deleteRepository(tenant.orgId, params.repositoryId)
						return new GithubDeleteRepositoryResponse(result)
					}),
				)
				.handle("githubSetTrackedBranch", ({ params, payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const result = yield* github.setTrackedBranch(
							tenant.orgId,
							params.repositoryId,
							payload.trackedBranch,
						)
						return new GithubSetTrackedBranchResponse(result)
					}),
				)
				.handle("githubSetCiTraces", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const result = yield* github.setCiTracesEnabled(tenant.orgId, payload.enabled)
						return new GithubSetCiTracesResponse(result)
					}),
				)
				.handle("githubSetAuditLog", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const result = yield* github.setAuditLogEnabled(tenant.orgId, payload.enabled)
						return new GithubSetAuditLogResponse(result)
					}),
				)
				.handle("githubSetAuditCategories", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "integrations:manage")
						const result = yield* github.setAuditCategories(tenant.orgId, payload.categories)
						return new GithubSetAuditCategoriesResponse(result)
					}),
				)
				.handle("githubSetPrReview", ({ params, payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "code_review:configure")
						// Switching review on for a repository that approves gives Maple that say there.
						const [settings, stored] = yield* Effect.all([
							github.getPrReviewSettings(tenant.orgId),
							github.getPrReviewConfig(tenant.orgId, params.repositoryId),
						])
						const autoApprove =
							mergePrReviewConfig(settings.defaults, stored).autoApprove === true
						if (payload.enabled && autoApprove) {
							yield* requirePermission(tenant.permissions, "code_review:auto_approve")
						}
						const result = yield* github.setPrReviewEnabled(
							tenant.orgId,
							params.repositoryId,
							payload.enabled,
						)
						yield* recordHttpAudit(
							result.enabled
								? "code_review.repository_enabled"
								: "code_review.repository_disabled",
							{ metadata: { repository_id: params.repositoryId, auto_approve: autoApprove } },
						)
						return new GithubSetPrReviewResponse(result)
					}),
				)
				.handle("githubSetPrReviewMany", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "code_review:configure")
						const settings = yield* github.getPrReviewSettings(tenant.orgId)
						// One read for every repository; an id the org does not have is skipped below.
						const configs = yield* github.getPrReviewConfigs(tenant.orgId, payload.repositoryIds)
						const autoApproves = new Map(
							Arr.map(
								[...configs],
								([repositoryId, stored]) =>
									[
										repositoryId,
										mergePrReviewConfig(settings.defaults, stored).autoApprove === true,
									] as const,
							),
						)
						if (payload.enabled && Arr.some([...autoApproves.values()], (approves) => approves)) {
							yield* requirePermission(tenant.permissions, "code_review:auto_approve")
						}
						const result = yield* github.setPrReviewEnabledMany(
							tenant.orgId,
							payload.repositoryIds,
							payload.enabled,
						)
						yield* Effect.forEach(
							result.repositoryIds,
							(repositoryId) =>
								recordHttpAudit(
									payload.enabled
										? "code_review.repository_enabled"
										: "code_review.repository_disabled",
									{
										metadata: {
											repository_id: repositoryId,
											auto_approve: autoApproves.get(repositoryId) === true,
										},
									},
								),
							{ concurrency: 10, discard: true },
						)
						return new GithubSetPrReviewManyResponse({
							repositoryIds: result.repositoryIds,
							enabled: payload.enabled,
						})
					}),
				)
				// Any member may read a repository's review settings and history; changing them needs code_review:configure.
				.handle("githubGetPrReviewConfig", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const config = yield* github.getPrReviewConfig(tenant.orgId, params.repositoryId)
						return new GithubPrReviewConfigResponse({ config })
					}),
				)
				.handle("githubSetPrReviewConfig", ({ params, payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "code_review:configure")
						const [settings, stored] = yield* Effect.all([
							github.getPrReviewSettings(tenant.orgId),
							github.getPrReviewConfig(tenant.orgId, params.repositoryId),
						])
						if (
							prReviewConfigNeedsAutoApprove({
								defaults: settings.defaults,
								stored,
								next: payload.config,
							})
						) {
							yield* requirePermission(tenant.permissions, "code_review:auto_approve")
						}
						const config = yield* github.setPrReviewConfig(
							tenant.orgId,
							params.repositoryId,
							payload.config,
						)
						yield* recordHttpAudit("code_review.repository_rules_updated", {
							metadata: {
								repository_id: params.repositoryId,
								auto_approve:
									mergePrReviewConfig(settings.defaults, config).autoApprove === true,
								auto_approve_was:
									mergePrReviewConfig(settings.defaults, stored).autoApprove === true,
							},
						})
						return new GithubPrReviewConfigResponse({ config })
					}),
				)
				.handle("githubGetPrReviewSettings", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const settings = yield* github.getPrReviewSettings(tenant.orgId)
						return new GithubPrReviewSettingsResponse({ settings })
					}),
				)
				.handle("githubSetPrReviewSettings", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requirePermission(tenant.permissions, "code_review:configure")
						const stored = yield* github.getPrReviewSettings(tenant.orgId)
						if (
							prReviewDefaultsNeedAutoApprove({
								stored: stored.defaults,
								next: payload.settings.defaults,
								repositoryApproves: yield* github.anyReviewedRepositoryAutoApproves(
									tenant.orgId,
								),
							})
						) {
							yield* requirePermission(tenant.permissions, "code_review:auto_approve")
						}
						const settings = yield* github.setPrReviewSettings(
							tenant.orgId,
							payload.settings,
							tenant.userId,
						)
						yield* recordHttpAudit("code_review.settings_updated", {
							metadata: {
								auto_approve: settings.defaults?.autoApprove === true,
								auto_approve_was: stored.defaults?.autoApprove === true,
								...Option.match(Option.fromUndefinedOr(settings.model), {
									onNone: () => undefined,
									onSome: (model) => ({ model }),
								}),
							},
						})
						return new GithubPrReviewSettingsResponse({ settings })
					}),
				)
				// No admin gate — any org member may resolve commit SHAs for hover cards.
				.handle("vcsCommitDetail", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const detail = yield* vcsCommits.resolveCommitDetail(tenant.orgId, params.sha)
						return new VcsCommitDetailResponse(detail)
					}),
				)
				.handle("vcsCommitDetails", ({ query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const shas = Arr.filter(
							Arr.map(Str.split(",")(query.shas), (sha) => Str.trim(sha)),
							(sha) => sha.length > 0,
						).slice(0, VCS_COMMIT_DETAILS_MAX_SHAS)
						// Unknown SHAs are probed after the response into the shared cache, for a later request.
						const details = yield* vcsCommits.resolveCommitDetails(tenant.orgId, shas, {
							probe: "deferred",
						})
						return new VcsCommitDetailsResponse({
							commits: Arr.map(details, (detail) => new VcsCommitDetailResponse(detail)),
						})
					}),
				)
				.handle("vcsCommitRanges", ({ query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const ranges = Arr.flatMap(Str.split(",")(query.ranges), (pair) => {
							const [base, head] = Str.split("..")(Str.trim(pair))
							return base && head ? [{ base, head }] : []
						}).slice(0, VCS_COMMIT_RANGES_MAX)
						const results = yield* vcsCommits.resolveCommitRanges(tenant.orgId, ranges, {
							limit: query.limit ?? 20,
						})
						return new VcsCommitRangesResponse({
							ranges: Arr.map(
								results,
								(range) =>
									new VcsCommitRangeResponse({
										...range,
										commits: Arr.map(
											range.commits,
											(detail) => new VcsCommitDetailResponse(detail),
										),
									}),
							),
						})
					}),
				)
				.handle("vcsPullRequests", ({ query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* Effect.annotateCurrentSpan({
							orgId: tenant.orgId,
							"vcs.repository.full_name": query.repository,
						})
						const pullRequests = yield* vcsSource
							.listPullRequests(tenant.orgId, query.repository, {
								limit: query.limit ?? VCS_PULL_REQUESTS_DEFAULT_LIMIT,
							})
							.pipe(
								// A repository this org has not connected is a client mistake, not
								// an upstream one — the picker only ever offers connected repos, so
								// reaching here means a hand-built request or a repo disconnected
								// mid-session.
								Effect.catchTag(
									"@maple/backend/vcs/VcsSourceRepositoryNotFoundError",
									(error) => new IntegrationsValidationError({ message: error.message }),
								),
							)
						yield* Effect.annotateCurrentSpan({ "result.rowCount": pullRequests.length })
						return new VcsPullRequestsResponse({
							repository: query.repository,
							pullRequests,
						})
					}).pipe(Effect.withSpan("HttpIntegrations.vcsPullRequests")),
				)
		)
	}),
)
