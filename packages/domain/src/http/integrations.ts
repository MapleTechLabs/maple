import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Effect, Schema, String as Str } from "effect"
import {
	AwsAccountId,
	GcpProjectId,
	GcpResourceNumber,
	GcpScopeType,
	ScrapeTargetId,
	SearchConsoleSiteId,
	SearchConsoleSiteUrl,
	SourceId,
	SupabaseProjectRef,
	UserId,
} from "@maple/primitives"
import { SessionAuthorization } from "./current-tenant"
import { OAuthCompleteRequest, OAuthCompleteResponse } from "./oauth-return"
import { HttpTaggedError } from "./error-policy"
import { PrReviewOrgSettings, PrReviewRepositoryConfig } from "./pr-review"
import { InfraPresenceRequest, InfraSurfaceLiteral } from "./query-engine"
import {
	GitCommitSha,
	PullRequestSummary,
	VcsAccountType,
	VcsCommitNotFoundError,
	VcsCommitShaInvalidError,
	VcsProviderId,
	VcsRepoSelection,
	VcsRepoStatus,
	VcsRepoSyncStatus,
	VcsRepositoryId,
	VcsRepositoryDiscovery,
} from "./vcs"

import { GcpCloudSqlSettings } from "../gcp"
import {
	GithubAuditCategoryChanges,
	GithubAuditCategoryStates,
	githubAuditCategoryStates,
} from "../github-audit"
export { GcpCloudSqlSettings } from "../gcp"

import { SupabaseAdvisorLint, SupabaseLogDrainSummary, SupabaseTopQuery } from "../supabase"
import { EndpointAccess, handlerChecks, requires } from "./endpoint-access"
export {
	SupabaseAdvisorKind,
	SupabaseAdvisorLevel,
	SupabaseAdvisorLint,
	SupabaseLogDrainSummary,
	SupabaseTopQuery,
} from "../supabase"

const RETURN_PATH_MAX_LENGTH = 2048
// One leading `/`, never `//` or `/\` (protocol-relative or backslash origin
// tricks), and no backslash, whitespace or control character anywhere — which
// leaves no room for a scheme or embedded credentials.
// oxlint-disable-next-line no-control-regex -- refusing control characters is the point
export const RETURN_PATH_PATTERN = /^\/(?![/\\])[^\\\s\u0000-\u001f\u007f]*$/u

/**
 * A path inside the Maple dashboard, e.g. `/integrations?connected=1`.
 *
 * The OAuth callback page renders this value as an href on the *API* origin, so
 * anything but a single-slash relative path is a stored-XSS / open-redirect sink
 * (`javascript:…` survives HTML escaping intact). Checking it here makes a
 * hostile value a 400 instead of a persisted payload.
 */
export const IntegrationReturnPath = Schema.String.check(
	Schema.isMaxLength(RETURN_PATH_MAX_LENGTH),
	Schema.isPattern(RETURN_PATH_PATTERN),
).pipe(
	Schema.brand("@maple/IntegrationReturnPath"),
	Schema.annotate({
		identifier: "@maple/IntegrationReturnPath",
		title: "Dashboard return path",
		description:
			"Relative path in the Maple dashboard to send the user back to, e.g. `/integrations?connected=1`. Absolute URLs and schemes are rejected.",
	}),
)
export type IntegrationReturnPath = typeof IntegrationReturnPath.Type

/**
 * Runtime guard for the same rule, for values read back out of storage — rows
 * persisted before the schema-level check existed are not trusted either.
 */
export const validateIntegrationReturnPath = (raw: string | null | undefined): string | null =>
	typeof raw === "string" && raw.length <= RETURN_PATH_MAX_LENGTH && RETURN_PATH_PATTERN.test(raw)
		? raw
		: null

/** What Maple does in Linear, one switch per feature of `INTEGRATION_FEATURES.linear`. */
export class LinearFeatureSwitches extends Schema.Class<LinearFeatureSwitches>("LinearFeatureSwitches")({
	openIssuesEnabled: Schema.Boolean,
	updateCommentsEnabled: Schema.Boolean,
	reopenIssuesEnabled: Schema.Boolean,
	resolveCommentsEnabled: Schema.Boolean,
}) {}

export class LinearIntegrationStatus extends Schema.Class<LinearIntegrationStatus>("LinearIntegrationStatus")(
	{
		connected: Schema.Boolean,
		/** The Linear workspace the app is installed in. */
		workspaceName: Schema.NullOr(Schema.String),
		connectedByUserId: Schema.NullOr(UserId),
		/** Set once Linear rejected the grant; the org must reconnect. */
		revoked: Schema.Boolean,
		/** optionalKey only for deploy-window compat; always sent. */
		features: Schema.optionalKey(LinearFeatureSwitches),
	},
) {}

/** Turns Linear features on or off; a field left out keeps its switch. */
export class LinearFeatureSettingsRequest extends Schema.Class<LinearFeatureSettingsRequest>(
	"LinearFeatureSettingsRequest",
)({
	openIssuesEnabled: Schema.optionalKey(Schema.Boolean),
	updateCommentsEnabled: Schema.optionalKey(Schema.Boolean),
	reopenIssuesEnabled: Schema.optionalKey(Schema.Boolean),
	resolveCommentsEnabled: Schema.optionalKey(Schema.Boolean),
}) {}

export class LinearTeamSummary extends Schema.Class<LinearTeamSummary>("LinearTeamSummary")({
	id: Schema.String,
	key: Schema.String,
	name: Schema.String,
}) {}

export class LinearTeamsListResponse extends Schema.Class<LinearTeamsListResponse>("LinearTeamsListResponse")(
	{
		teams: Schema.Array(LinearTeamSummary),
	},
) {}

export class LinearStartConnectRequest extends Schema.Class<LinearStartConnectRequest>(
	"LinearStartConnectRequest",
)({
	returnTo: Schema.optionalKey(IntegrationReturnPath),
}) {}

export class LinearStartConnectResponse extends Schema.Class<LinearStartConnectResponse>(
	"LinearStartConnectResponse",
)({
	redirectUrl: Schema.String,
	state: Schema.String,
}) {}

export class LinearDisconnectResponse extends Schema.Class<LinearDisconnectResponse>(
	"LinearDisconnectResponse",
)({
	disconnected: Schema.Boolean,
}) {}

/** One saved Search Console property and where its daily import stands. */
export class SearchConsoleSiteStatus extends Schema.Class<SearchConsoleSiteStatus>("SearchConsoleSiteStatus")(
	{
		id: SearchConsoleSiteId,
		siteUrl: SearchConsoleSiteUrl,
		permissionLevel: Schema.String,
		enabled: Schema.Boolean,
		/** Newest day (YYYY-MM-DD) imported, possibly today's partial day; null before the first import. */
		watermarkDate: Schema.NullOr(Schema.String),
		/** Oldest day (YYYY-MM-DD) imported so far; history before it is still importing. */
		backfillDate: Schema.NullOr(Schema.String),
		lastSyncedAt: Schema.NullOr(Schema.Number),
		lastError: Schema.NullOr(Schema.String),
	},
) {}

export class SearchConsoleIntegrationStatus extends Schema.Class<SearchConsoleIntegrationStatus>(
	"SearchConsoleIntegrationStatus",
)({
	/** False when this deployment has no Google OAuth client, so connecting cannot work. */
	configured: Schema.Boolean,
	connected: Schema.Boolean,
	/** The Google account that granted access. */
	accountEmail: Schema.NullOr(Schema.String),
	connectedByUserId: Schema.NullOr(UserId),
	/** Set once Google rejected the grant; the org must reconnect. */
	revoked: Schema.Boolean,
	sites: Schema.Array(SearchConsoleSiteStatus),
}) {}

const DOMAIN_PROPERTY_PREFIX = "sc-domain:"

/** A Search Console property as people read it: `sc-domain:maple.dev` is "maple.dev (domain)". */
export const searchConsoleSiteLabel = (siteUrl: string): string =>
	Str.startsWith(DOMAIN_PROPERTY_PREFIX)(siteUrl)
		? `${Str.slice(DOMAIN_PROPERTY_PREFIX.length)(siteUrl)} (domain)`
		: siteUrl

/** A property the connected Google account can see, for the site picker. */
export class SearchConsoleSiteChoice extends Schema.Class<SearchConsoleSiteChoice>("SearchConsoleSiteChoice")(
	{
		siteUrl: Schema.String,
		permissionLevel: Schema.String,
		/** False for unverified properties, which have no data to import. */
		selectable: Schema.Boolean,
		enabled: Schema.Boolean,
	},
) {}

export class SearchConsoleAvailableSitesResponse extends Schema.Class<SearchConsoleAvailableSitesResponse>(
	"SearchConsoleAvailableSitesResponse",
)({
	sites: Schema.Array(SearchConsoleSiteChoice),
}) {}

export const SEARCH_CONSOLE_MAX_SELECTED_SITES = 100

/** The full set of properties to import; every other saved property is turned off. */
export class SearchConsoleSaveSitesRequest extends Schema.Class<SearchConsoleSaveSitesRequest>(
	"SearchConsoleSaveSitesRequest",
)({
	siteUrls: Schema.Array(SearchConsoleSiteUrl).check(Schema.isMaxLength(SEARCH_CONSOLE_MAX_SELECTED_SITES)),
}) {}

export class SearchConsoleStartConnectRequest extends Schema.Class<SearchConsoleStartConnectRequest>(
	"SearchConsoleStartConnectRequest",
)({
	returnTo: Schema.optionalKey(IntegrationReturnPath),
}) {}

export class SearchConsoleStartConnectResponse extends Schema.Class<SearchConsoleStartConnectResponse>(
	"SearchConsoleStartConnectResponse",
)({
	redirectUrl: Schema.String,
	state: Schema.String,
}) {}

export class SearchConsoleDisconnectResponse extends Schema.Class<SearchConsoleDisconnectResponse>(
	"SearchConsoleDisconnectResponse",
)({
	disconnected: Schema.Boolean,
}) {}

/** Result of the import the dashboard runs right after saving properties, so data lands without the cron. */
export class SearchConsolePrimeResponse extends Schema.Class<SearchConsolePrimeResponse>(
	"SearchConsolePrimeResponse",
)({
	/** False when the org has no live Google grant, so nothing imported. */
	connected: Schema.Boolean,
	/** False when the import hit its time budget; the next cron tick resumes it. */
	complete: Schema.Boolean,
}) {}

/** Per-zone edge-analytics collection state (from the GraphQL Analytics poller). */
export class CloudflareAnalyticsZoneStatus extends Schema.Class<CloudflareAnalyticsZoneStatus>(
	"CloudflareAnalyticsZoneStatus",
)({
	id: Schema.String,
	name: Schema.String,
	enabled: Schema.Boolean,
	lastSyncedAt: Schema.NullOr(Schema.Number),
	lastError: Schema.NullOr(Schema.String),
	/** Last successfully-ingested 5-min bucket (epoch ms) — how far the poller has caught up. */
	watermarkAt: Schema.NullOr(Schema.Number),
	/**
	 * History frontier (epoch ms): the poller walks this DOWN toward the 24h floor after the
	 * head is live, so it doubles as backfill progress. Null before the first head poll seeds
	 * it, and once history is complete. optionalKey only for deploy-window compat; always sent.
	 */
	backfillAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	/**
	 * False when the customer turned collection off for this zone. Separate from `enabled`, which
	 * is the poller's own state. optionalKey only for deploy-window compat; always sent.
	 */
	watched: Schema.optionalKey(Schema.Boolean),
}) {}

/** Account-level Workers invocation-metrics collection state. */
export class CloudflareAnalyticsWorkersStatus extends Schema.Class<CloudflareAnalyticsWorkersStatus>(
	"CloudflareAnalyticsWorkersStatus",
)({
	enabled: Schema.Boolean,
	lastSyncedAt: Schema.NullOr(Schema.Number),
	lastError: Schema.NullOr(Schema.String),
	/** Last successfully-ingested 5-min bucket (epoch ms) — how far the poller has caught up. */
	watermarkAt: Schema.NullOr(Schema.Number),
	/** History frontier (epoch ms) — see {@link CloudflareAnalyticsZoneStatus.backfillAt}. */
	backfillAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
}) {}

/**
 * One Cloudflare account covered by the org's OAuth grant (a single consent screen may tick
 * several) with its collection state. `analyticsCapable` is false when the stored grant
 * predates the analytics scopes — the UI offers an "Update access" reconnect; `revoked` means
 * Cloudflare rejected the grant (which is grant-wide: one token covers every account) and the
 * poller skips it until reconnect.
 */
export class CloudflareConnectedAccountStatus extends Schema.Class<CloudflareConnectedAccountStatus>(
	"CloudflareConnectedAccountStatus",
)({
	accountId: Schema.String,
	accountName: Schema.NullOr(Schema.String),
	connectedByUserId: Schema.NullOr(UserId),
	scope: Schema.String,
	analyticsCapable: Schema.Boolean,
	revoked: Schema.Boolean,
	zones: Schema.Array(CloudflareAnalyticsZoneStatus),
	workers: Schema.NullOr(CloudflareAnalyticsWorkersStatus),
	/** Whether zones discovered later are collected. optionalKey only for deploy-window compat. */
	watchNewZones: Schema.optionalKey(Schema.Boolean),
}) {}

/**
 * Connection state of the Cloudflare integration. `accounts` carries every account the org's
 * grant covers; the top-level `accountId`/`accountName`/`scope`/`zones`/`workers` fields are
 * the pre-multi-account single-account view (first account + all accounts' zones merged),
 * kept so bundles from before `accounts` existed keep rendering during a deploy window.
 */
/** What the grant collects, one switch per feature of `INTEGRATION_FEATURES.cloudflare`. */
export class CloudflareFeatureSwitches extends Schema.Class<CloudflareFeatureSwitches>(
	"CloudflareFeatureSwitches",
)({
	httpTrafficEnabled: Schema.Boolean,
	firewallEnabled: Schema.Boolean,
	dnsEnabled: Schema.Boolean,
	workersEnabled: Schema.Boolean,
	queuesEnabled: Schema.Boolean,
	durableObjectsEnabled: Schema.Boolean,
}) {}

export class CloudflareIntegrationStatus extends Schema.Class<CloudflareIntegrationStatus>(
	"CloudflareIntegrationStatus",
)({
	connected: Schema.Boolean,
	accountId: Schema.NullOr(Schema.String),
	accountName: Schema.NullOr(Schema.String),
	connectedByUserId: Schema.NullOr(UserId),
	scope: Schema.NullOr(Schema.String),
	analyticsCapable: Schema.Boolean,
	/**
	 * When the grant was first established (epoch ms) — how the UI tells a normal
	 * still-collecting first few minutes from a connection that has stopped producing data.
	 * optionalKey only for deploy-window compat; always sent when connected.
	 */
	connectedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	/** optionalKey only for deploy-window compat; always sent. */
	accounts: Schema.optionalKey(Schema.Array(CloudflareConnectedAccountStatus)),
	zones: Schema.Array(CloudflareAnalyticsZoneStatus),
	workers: Schema.NullOr(CloudflareAnalyticsWorkersStatus),
	/** optionalKey only for deploy-window compat; always sent. */
	features: Schema.optionalKey(CloudflareFeatureSwitches),
}) {}

/**
 * One hourly bucket of ingested Cloudflare edge data. Buckets are sparse —
 * hours with no ingested rows are omitted; the client zero-fills the window.
 */
export class CloudflareUsageBucket extends Schema.Class<CloudflareUsageBucket>("CloudflareUsageBucket")({
	/** Start of the hour, epoch ms. */
	bucketStart: Schema.Number,
	/** Sum of the request-count metric values in the bucket. */
	requests: Schema.Number,
	/** Raw metric datapoints ingested in the bucket. */
	datapoints: Schema.Number,
}) {}

/**
 * Ingest proof for one Cloudflare-derived service (a zone or a Worker script) over the
 * usage window — computed from the warehouse, not the poller's bookkeeping, so it shows
 * the data actually queryable in dashboards.
 */
export class CloudflareServiceUsage extends Schema.Class<CloudflareServiceUsage>("CloudflareServiceUsage")({
	/** Warehouse ServiceName: `cloudflare/{zone}`, `cloudflare-worker/{script}`, `cloudflare-queue/{queue}`, …. */
	serviceName: Schema.String,
	kind: Schema.Literals(["zone", "worker", "queue"]),
	/** Zone or Worker script name with the ServiceName prefix stripped. */
	displayName: Schema.String,
	totalRequests: Schema.Number,
	totalDatapoints: Schema.Number,
	/** Most recent metric timestamp in the warehouse (epoch ms) — end-to-end delivery proof. */
	lastDataAt: Schema.NullOr(Schema.Number),
	buckets: Schema.Array(CloudflareUsageBucket),
}) {}

/** Warehouse-derived Cloudflare ingest usage for the org, fixed at the last 24h hourly. */
export class CloudflareUsageResponse extends Schema.Class<CloudflareUsageResponse>("CloudflareUsageResponse")(
	{
		windowStart: Schema.Number,
		windowEnd: Schema.Number,
		bucketSeconds: Schema.Number,
		totalRequests: Schema.Number,
		/**
		 * Total requests in the previous window `[windowStart − 24h, windowStart)` — backs the
		 * "vs previous 24h" delta. optionalKey only for deploy-window compat; always sent.
		 */
		previousTotalRequests: Schema.optionalKey(Schema.Number),
		/** Org-wide mitigated firewall events (block/challenge) in the current window. Always sent. */
		firewallBlockedEvents: Schema.optionalKey(Schema.Number),
		services: Schema.Array(CloudflareServiceUsage),
	},
) {}

/**
 * Live top-hosts/top-paths lookup for one zone, proxied straight to Cloudflare's GraphQL
 * Analytics API — path cardinality is far too high to store as metrics, so this is computed
 * on demand (and edge-cached briefly) instead of read from the warehouse.
 */
export class CloudflareTopTrafficRequest extends Schema.Class<CloudflareTopTrafficRequest>(
	"CloudflareTopTrafficRequest",
)({
	zoneName: Schema.String,
	dimension: Schema.Literals(["host", "path"]),
	/** Window bounds, epoch ms. Bounded server-side by the zone plan's retention. */
	startTime: Schema.Number,
	endTime: Schema.Number,
	/** Top-N size; defaults to 15, capped at 50. */
	limit: Schema.optionalKey(Schema.Number),
	/**
	 * Server-side substring match, applied by Cloudflare before ranking. This is what makes the
	 * live lookup worth having: it reaches keys the stored per-window top-N never kept.
	 */
	contains: Schema.optionalKey(Schema.String),
	hosts: Schema.optionalKey(Schema.Array(Schema.String)),
	countries: Schema.optionalKey(Schema.Array(Schema.String)),
	methods: Schema.optionalKey(Schema.Array(Schema.String)),
	cacheStatuses: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

export class CloudflareTopTrafficRow extends Schema.Class<CloudflareTopTrafficRow>("CloudflareTopTrafficRow")(
	{
		/** Hostname or path, depending on the requested dimension. */
		key: Schema.String,
		/** ABR-adjusted request estimate. */
		requests: Schema.Number,
		bytes: Schema.Number,
		errors5xx: Schema.Number,
	},
) {}

export class CloudflareTopTrafficResponse extends Schema.Class<CloudflareTopTrafficResponse>(
	"CloudflareTopTrafficResponse",
)({
	rows: Schema.Array(CloudflareTopTrafficRow),
	/**
	 * Set instead of failing when Cloudflare can't serve the query for this zone/plan
	 * (authz, dataset unavailable) — the UI renders it as an inline empty-state.
	 */
	unavailableReason: Schema.NullOr(Schema.String),
}) {}

export class CloudflareStartConnectRequest extends Schema.Class<CloudflareStartConnectRequest>(
	"CloudflareStartConnectRequest",
)({
	returnTo: Schema.optionalKey(IntegrationReturnPath),
}) {}

export class CloudflareStartConnectResponse extends Schema.Class<CloudflareStartConnectResponse>(
	"CloudflareStartConnectResponse",
)({
	redirectUrl: Schema.String,
	state: Schema.String,
}) {}

export class CloudflareZoneWatchSetting extends Schema.Class<CloudflareZoneWatchSetting>(
	"CloudflareZoneWatchSetting",
)({
	zoneId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
	watched: Schema.Boolean,
}) {}

/**
 * Replaces one account's zone selection. `zones` lists explicit choices; a zone it leaves out
 * follows `watchNewZones`.
 */
export class CloudflareZoneSettingsRequest extends Schema.Class<CloudflareZoneSettingsRequest>(
	"CloudflareZoneSettingsRequest",
)({
	accountId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
	watchNewZones: Schema.Boolean,
	zones: Schema.Array(CloudflareZoneWatchSetting).check(Schema.isMaxLength(5000)),
}) {}

/** Turns Cloudflare features on or off; a field left out keeps its switch. */
export class CloudflareFeatureSettingsRequest extends Schema.Class<CloudflareFeatureSettingsRequest>(
	"CloudflareFeatureSettingsRequest",
)({
	httpTrafficEnabled: Schema.optionalKey(Schema.Boolean),
	firewallEnabled: Schema.optionalKey(Schema.Boolean),
	dnsEnabled: Schema.optionalKey(Schema.Boolean),
	workersEnabled: Schema.optionalKey(Schema.Boolean),
	queuesEnabled: Schema.optionalKey(Schema.Boolean),
	durableObjectsEnabled: Schema.optionalKey(Schema.Boolean),
}) {}

export class CloudflareDisconnectResponse extends Schema.Class<CloudflareDisconnectResponse>(
	"CloudflareDisconnectResponse",
)({
	disconnected: Schema.Boolean,
}) {}

/**
 * Result of the post-connect prime poll. The dashboard fires this the moment a grant lands so
 * the integration fills in immediately instead of waiting on the alerting cron's next five-minute tick —
 * the OAuth callback used to run it inline, which left the popup blank for the duration.
 */
export class CloudflarePrimeResponse extends Schema.Class<CloudflarePrimeResponse>("CloudflarePrimeResponse")(
	{
		/**
		 * False when the org has no usable grant — the poll was a no-op. Lets the caller tell a
		 * premature prime (fired before the callback committed) from one that really ran.
		 */
		connected: Schema.Boolean,
		/** False when the poll hit its time budget; whatever is left resumes on the next cron tick. */
		complete: Schema.Boolean,
	},
) {}

// These camelCase, epoch-ms shapes are the method signatures of
// `PlanetScaleConnectionService` / `PlanetScaleService`. The v2 handlers map
// them to the snake_case/ISO wire format at the boundary.

/**
 * The managed scrape target this connection auto-provisioned — surfaced on the
 * integration card so scraping health and branch filters are editable there
 * (managed rows are hidden from the generic scrape-target UI).
 */
export class PlanetScaleScrapeTargetSummary extends Schema.Class<PlanetScaleScrapeTargetSummary>(
	"PlanetScaleScrapeTargetSummary",
)({
	id: ScrapeTargetId,
	enabled: Schema.Boolean,
	scrapeIntervalSeconds: Schema.Number,
	includeBranches: Schema.Array(Schema.String),
	excludeBranches: Schema.Array(Schema.String),
	/** Epoch ms of the last successful scrape; null before the first one. */
	lastScrapeAt: Schema.NullOr(Schema.Number),
	lastScrapeError: Schema.NullOr(Schema.String),
}) {}

export class PlanetScaleApiMetricsStatus extends Schema.Class<PlanetScaleApiMetricsStatus>(
	"PlanetScaleApiMetricsStatus",
)({
	/** Epoch ms of the last poll that landed its window; null before the first. */
	lastPolledAt: Schema.NullOr(Schema.Number),
	lastError: Schema.NullOr(Schema.String),
}) {}

export const PlanetScaleWebhookState = Schema.Literals([
	"active",
	"pending",
	"failing",
	"needs_reauthorization",
])

/** The webhooks Maple registers on the bound organization's databases. */
export class PlanetScaleWebhookStatus extends Schema.Class<PlanetScaleWebhookStatus>(
	"PlanetScaleWebhookStatus",
)({
	/**
	 * `needs_reauthorization`: the grant predates the `write_databases` access webhooks need.
	 * `pending`: not every database has one yet. `failing`: registering one failed.
	 */
	state: PlanetScaleWebhookState,
	registeredDatabases: Schema.Number,
	databases: Schema.Number,
	/** The most recent registration failure, or null. */
	lastError: Schema.NullOr(Schema.String),
}) {}

export class PlanetScaleIntegrationStatus extends Schema.Class<PlanetScaleIntegrationStatus>(
	"PlanetScaleIntegrationStatus",
)({
	connected: Schema.Boolean,
	/**
	 * OAuth grant stored but no organization bound yet — the UI shows the org
	 * picker. Mutually exclusive with `connected`.
	 */
	pendingOrgSelection: Schema.Boolean,
	/** PlanetScale organization slug the connection is bound to. */
	organization: Schema.NullOr(Schema.String),
	connectedByUserId: Schema.NullOr(UserId),
	/** API permissions probed at org-binding time (e.g. readMetricsEndpoints). */
	detectedPermissions: Schema.NullOr(Schema.Record(Schema.String, Schema.Boolean)),
	/**
	 * Where branch metrics come from: `api` polls PlanetScale's metrics API on the
	 * OAuth grant; `service_token` scrapes Prometheus with a token stored on the
	 * managed target (connections set up before the API existed).
	 */
	metricsAuth: Schema.Literals(["api", "service_token"]),
	/** The metrics API poller's progress; null for `service_token` and before binding. */
	apiMetrics: Schema.NullOr(PlanetScaleApiMetricsStatus),
	scrapeTarget: Schema.NullOr(PlanetScaleScrapeTargetSummary),
	/** Null until an organization is bound. */
	webhooks: Schema.NullOr(PlanetScaleWebhookStatus),
	/** The person's switches (`INTEGRATION_FEATURES.planetscale`); both on until changed. */
	metricsEnabled: Schema.Boolean,
	eventsEnabled: Schema.Boolean,
	/** Epoch ms of the last successful inventory refresh; null before the first. */
	lastInventoryAt: Schema.NullOr(Schema.Number),
	lastInventoryError: Schema.NullOr(Schema.String),
	/**
	 * Epoch ms the OAuth grant was revoked, or null while it is live. Without
	 * this the UI can only infer a revoked grant from whichever downstream call
	 * happened to fail first, so the same cause surfaced as three different
	 * error strings in three unrelated places.
	 */
	revokedAt: Schema.NullOr(Schema.Number),
	/** Epoch ms the access token expires; refresh happens well before this. */
	expiresAt: Schema.NullOr(Schema.Number),
}) {}

/** Turns PlanetScale features on or off; a field left out keeps its switch. */
export class PlanetScaleFeaturesRequest extends Schema.Class<PlanetScaleFeaturesRequest>(
	"PlanetScaleFeaturesRequest",
)({
	metricsEnabled: Schema.optionalKey(Schema.Boolean),
	eventsEnabled: Schema.optionalKey(Schema.Boolean),
}) {}

export class PlanetScaleStartConnectRequest extends Schema.Class<PlanetScaleStartConnectRequest>(
	"PlanetScaleStartConnectRequest",
)({
	returnTo: Schema.optionalKey(IntegrationReturnPath),
}) {}

export class PlanetScaleStartConnectResponse extends Schema.Class<PlanetScaleStartConnectResponse>(
	"PlanetScaleStartConnectResponse",
)({
	redirectUrl: Schema.String,
	state: Schema.String,
}) {}

/** One PlanetScale organization the OAuth grant can access — org-picker material. */
export class PlanetScaleOrganizationSummary extends Schema.Class<PlanetScaleOrganizationSummary>(
	"PlanetScaleOrganizationSummary",
)({
	id: Schema.String,
	name: Schema.String,
}) {}

export class PlanetScaleOrganizationsResponse extends Schema.Class<PlanetScaleOrganizationsResponse>(
	"PlanetScaleOrganizationsResponse",
)({
	organizations: Schema.Array(PlanetScaleOrganizationSummary),
}) {}

/**
 * Bind the stored OAuth grant to one PlanetScale organization and provision the
 * managed scrape target. Called automatically from the OAuth callback when the
 * grant reaches exactly one org, or from the org picker otherwise. Re-binding
 * (changing org / editing filters) is an upsert.
 */
export class PlanetScaleSelectOrganizationRequest extends Schema.Class<PlanetScaleSelectOrganizationRequest>(
	"PlanetScaleSelectOrganizationRequest",
)({
	/** PlanetScale organization slug. */
	organization: Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()),
	/** Branch glob allowlist for the managed scrape target (omit/empty = all branches). */
	includeBranches: Schema.optionalKey(Schema.Array(Schema.String)),
	/** Branch glob denylist for the managed scrape target (e.g. `pr-*`). */
	excludeBranches: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

export class PlanetScaleDisconnectResponse extends Schema.Class<PlanetScaleDisconnectResponse>(
	"PlanetScaleDisconnectResponse",
)({
	disconnected: Schema.Boolean,
}) {}

/**
 * Attach a service token (permission: read_metrics_endpoints only) to the
 * managed scrape target. PlanetScale's Prometheus discovery + branch metrics
 * endpoints authenticate with service tokens, not OAuth bearers — this is the
 * one manual step the OAuth flow can't cover.
 */
export class PlanetScaleMetricsTokenRequest extends Schema.Class<PlanetScaleMetricsTokenRequest>(
	"PlanetScaleMetricsTokenRequest",
)({
	tokenId: Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()),
	tokenSecret: Schema.String.check(Schema.isMinLength(1)),
}) {}

export class PlanetScaleBranchSummary extends Schema.Class<PlanetScaleBranchSummary>(
	"PlanetScaleBranchSummary",
)({
	id: Schema.String,
	name: Schema.String,
	production: Schema.Boolean,
	ready: Schema.Boolean,
}) {}

/** One database from the org's polled PlanetScale inventory. */
export class PlanetScaleDatabaseSummary extends Schema.Class<PlanetScaleDatabaseSummary>(
	"PlanetScaleDatabaseSummary",
)({
	id: Schema.String,
	name: Schema.String,
	/** Product kind: "mysql" (Vitess) or "postgresql". */
	kind: Schema.String,
	state: Schema.NullOr(Schema.String),
	region: Schema.NullOr(Schema.String),
	plan: Schema.NullOr(Schema.String),
	branches: Schema.Array(PlanetScaleBranchSummary),
}) {}

export class PlanetScaleDatabasesResponse extends Schema.Class<PlanetScaleDatabasesResponse>(
	"PlanetScaleDatabasesResponse",
)({
	databases: Schema.Array(PlanetScaleDatabaseSummary),
	/** Epoch ms of the last successful inventory refresh; null before the first. */
	lastInventoryAt: Schema.NullOr(Schema.Number),
}) {}

/**
 * One Hyperdrive config from the org's polled Cloudflare inventory. The origin fields
 * identify what actually sits behind the service map's collapsed Hyperdrive node —
 * the web client matches `originDatabase` against the PlanetScale inventory.
 */
export class CloudflareHyperdriveConfigSummary extends Schema.Class<CloudflareHyperdriveConfigSummary>(
	"CloudflareHyperdriveConfigSummary",
)({
	/** Cloudflare's 32-hex Hyperdrive config id. */
	id: Schema.String,
	name: Schema.String,
	/** Null for the VPC-service origin variant (no public host). */
	originHost: Schema.NullOr(Schema.String),
	/** Null for the Access-client and VPC origin variants. */
	originPort: Schema.NullOr(Schema.Number),
	/** "mysql" | "postgres" | "postgresql". */
	originScheme: Schema.String,
	originDatabase: Schema.String,
	originUser: Schema.NullOr(Schema.String),
}) {}

export class CloudflareHyperdrivesResponse extends Schema.Class<CloudflareHyperdrivesResponse>(
	"CloudflareHyperdrivesResponse",
)({
	configs: Schema.Array(CloudflareHyperdriveConfigSummary),
}) {}

/**
 * Manual webhook setup material (admin-only): the endpoint path to register in
 * PlanetScale's per-database webhook settings, and the HMAC secret Maple
 * verifies deliveries with.
 */
export class PlanetScaleWebhookConfigResponse extends Schema.Class<PlanetScaleWebhookConfigResponse>(
	"PlanetScaleWebhookConfigResponse",
)({
	configured: Schema.Boolean,
	/** Absolute webhook URL to paste into PlanetScale (built from the API origin). */
	url: Schema.NullOr(Schema.String),
	secret: Schema.NullOr(Schema.String),
}) {}

/**
 * Live top-queries lookup for one database branch, proxied to PlanetScale's
 * Query Insights API — per-fingerprint cardinality is far too high to store as
 * metrics, so this is computed on demand (and edge-cached briefly), mirroring
 * the Cloudflare top-traffic pattern.
 */
export class PlanetScaleQueryInsightsRequest extends Schema.Class<PlanetScaleQueryInsightsRequest>(
	"PlanetScaleQueryInsightsRequest",
)({
	database: Schema.String.check(Schema.isMinLength(1)),
	/** Branch to inspect; defaults to the database's production branch. */
	branch: Schema.optionalKey(Schema.String),
	/** Window bounds, epoch ms. */
	startTime: Schema.Number,
	endTime: Schema.Number,
	/** Top-N by total time; defaults to 10, capped at 25. */
	limit: Schema.optionalKey(Schema.Number),
}) {}

export class PlanetScaleQueryInsightRow extends Schema.Class<PlanetScaleQueryInsightRow>(
	"PlanetScaleQueryInsightRow",
)({
	fingerprint: Schema.String,
	normalizedSql: Schema.String,
	statementType: Schema.NullOr(Schema.String),
	queryCount: Schema.Number,
	errorCount: Schema.Number,
	totalDurationMillis: Schema.Number,
	timePerQueryMillis: Schema.Number,
	p50LatencyMillis: Schema.Number,
	p99LatencyMillis: Schema.Number,
	rowsReadPerQuery: Schema.Number,
	rowsReturnedPerQuery: Schema.Number,
	/** Epoch ms; null when PlanetScale reported none. */
	lastRunAt: Schema.NullOr(Schema.Number),
}) {}

export class PlanetScaleQueryInsightsResponse extends Schema.Class<PlanetScaleQueryInsightsResponse>(
	"PlanetScaleQueryInsightsResponse",
)({
	/** The branch actually queried (resolved server-side when omitted). */
	branch: Schema.String,
	rows: Schema.Array(PlanetScaleQueryInsightRow),
	/**
	 * Set instead of failing when PlanetScale can't serve the lookup (token
	 * missing read_database, unknown branch) — the UI renders it inline.
	 */
	unavailableReason: Schema.NullOr(Schema.String),
}) {}

/**
 * The PlanetScale lifecycle timeline for a window: deploy-request transitions
 * and branch state changes. Backs both the chart markers on the database
 * drill-in and the activity feed under them.
 */
export const PlanetScaleEventCategory = Schema.Literals([
	"deploy_request",
	"branch",
	"database",
	"cluster",
	"keyspace",
])

export class PlanetScaleEventsRequest extends Schema.Class<PlanetScaleEventsRequest>(
	"PlanetScaleEventsRequest",
)({
	/** Omit for the org-wide feed. */
	database: Schema.optionalKey(Schema.String),
	/**
	 * Narrows branch-scoped rows. Deploy requests span two branches and carry no
	 * single one, so they are never filtered out by this.
	 */
	branch: Schema.optionalKey(Schema.String),
	/** Window bounds, epoch ms. */
	startTime: Schema.Number,
	endTime: Schema.Number,
	categories: Schema.optionalKey(Schema.Array(PlanetScaleEventCategory)),
	/** Defaults to 100, capped at 500. */
	limit: Schema.optionalKey(Schema.Number),
	/** Keyset cursor from the previous page's `nextCursor`. */
	cursor: Schema.optionalKey(Schema.String),
}) {}

export class PlanetScaleEventSummary extends Schema.Class<PlanetScaleEventSummary>("PlanetScaleEventSummary")(
	{
		id: Schema.String,
		databaseName: Schema.String,
		/** "" for events that belong to no single branch (deploy requests). */
		branchName: Schema.String,
		/**
		 * One of `PlanetScaleEventCategory` in practice, but typed as a plain string
		 * on the way out: the classifier is deliberately forward-compatible, so a
		 * category added by a newer poller must render as an unknown row in the feed
		 * rather than fail the whole response's decode.
		 */
		category: Schema.String,
		/** Raw PlanetScale event string, e.g. "deploy_request.schema_applied". */
		eventType: Schema.String,
		state: Schema.NullOr(Schema.String),
		/** Deploy-request number or branch id; "" when the event has none. */
		externalId: Schema.String,
		title: Schema.String,
		/** "webhook" (live) or "backfill" (REST history). */
		source: Schema.String,
		actorLogin: Schema.NullOr(Schema.String),
		url: Schema.NullOr(Schema.String),
		/** Epoch ms, truncated to the second. */
		occurredAt: Schema.Number,
	},
) {}

export class PlanetScaleEventsResponse extends Schema.Class<PlanetScaleEventsResponse>(
	"PlanetScaleEventsResponse",
)({
	/** Newest first. */
	events: Schema.Array(PlanetScaleEventSummary),
	/** Null when this is the last page. */
	nextCursor: Schema.NullOr(Schema.String),
}) {}

/** One branch a repo knows about — an option in the tracked-branch picker. */
export class GithubBranchSummary extends Schema.Class<GithubBranchSummary>("GithubBranchSummary")({
	name: Schema.String,
	isDefault: Schema.Boolean,
}) {}

/** One synced repository, surfaced read-only so the dashboard can watch backfill. */
export class GithubRepoSummary extends Schema.Class<GithubRepoSummary>("GithubRepoSummary")({
	// Maple's internal repository id — the stable handle for delete-from-Maple.
	// The provider's `externalRepoId` is an internal sync detail, not surfaced here.
	id: VcsRepositoryId,
	fullName: Schema.String,
	htmlUrl: Schema.String,
	isPrivate: Schema.Boolean,
	// Access lifecycle: "active" or "removed" (provider revoked access — see VcsRepoStatus).
	status: VcsRepoStatus,
	syncStatus: VcsRepoSyncStatus,
	lastSyncedAt: Schema.NullOr(Schema.Number),
	lastSyncError: Schema.NullOr(Schema.String),
	// The single branch this repo tracks (only its commits are synced). Falls back
	// to the default branch for a legacy row whose tracked branch was never set.
	trackedBranch: Schema.NullOr(Schema.String),
	// All branches the repo knows about (names only) — the picker's options.
	branches: Schema.Array(GithubBranchSummary),
	/** Maple reviews this repository's pull requests for observability gaps. Off by default. */
	prReviewEnabled: Schema.Boolean,
	/** Pull requests opened on the repository in the last 7 days, review on or off. */
	pullRequestsOpened7d: Schema.Number,
}) {}

/**
 * The dashboard-facing connection state of the GitHub integration:
 * - `connected`: a live, active installation.
 * - `disconnected`: the Maple GitHub App was uninstalled (or access fully revoked)
 *   on GitHub's side. The installation row and its synced data are KEPT — never
 *   auto-deleted — so the dashboard can explain what happened and offer a reconnect.
 * - `suspended`: GitHub temporarily suspended the installation; reconnect/reactivate.
 * - `not_connected`: this org has never connected GitHub (the first-run state).
 * `connected` (boolean) stays as the `state === "connected"` shorthand the card keys on.
 */
export const GithubConnectionState = Schema.Literals([
	"connected",
	"disconnected",
	"suspended",
	"not_connected",
]).annotate({ identifier: "@maple/GithubConnectionState", title: "GitHub Connection State" })
export type GithubConnectionState = typeof GithubConnectionState.Type

export class GithubIntegrationStatus extends Schema.Class<GithubIntegrationStatus>("GithubIntegrationStatus")(
	{
		connected: Schema.Boolean,
		// Finer-grained than `connected`: distinguishes a never-connected org from one
		// whose installation was deactivated on GitHub (so the dashboard can say why).
		state: GithubConnectionState,
		accountLogin: Schema.NullOr(Schema.String),
		accountType: Schema.NullOr(VcsAccountType),
		repositorySelection: Schema.NullOr(VcsRepoSelection),
		/** Whether GitHub Actions runs become traces. True before the org has connected. */
		ciTracesEnabled: Schema.Boolean,
		/** Whether organization and repository changes go to the Security audit log. True before the org has connected. */
		auditLogEnabled: Schema.Boolean,
		/** Whether each audit category is collected, its default before the org has connected. */
		auditCategories: GithubAuditCategoryStates.pipe(
			// An API from before the categories sends none: every category reads as its default.
			Schema.withDecodingDefaultKey(Effect.sync(() => githubAuditCategoryStates({}))),
		),
		repositoryDiscovery: Schema.NullOr(VcsRepositoryDiscovery),
		repositories: Schema.Array(GithubRepoSummary),
	},
) {}

export class GithubStartConnectRequest extends Schema.Class<GithubStartConnectRequest>(
	"GithubStartConnectRequest",
)({
	returnTo: Schema.optionalKey(IntegrationReturnPath),
	/** Open the App install page instead of user authorization ("Install on another GitHub account"). */
	mode: Schema.optionalKey(Schema.Literal("install")),
}) {}

export class GithubStartConnectResponse extends Schema.Class<GithubStartConnectResponse>(
	"GithubStartConnectResponse",
)({
	redirectUrl: Schema.String,
	state: Schema.String,
}) {}

export class GithubSelectInstallationRequest extends Schema.Class<GithubSelectInstallationRequest>(
	"GithubSelectInstallationRequest",
)({
	state: Schema.String,
	installationId: Schema.String,
}) {}

export class GithubSelectInstallationResponse extends Schema.Class<GithubSelectInstallationResponse>(
	"GithubSelectInstallationResponse",
)({
	connected: Schema.Literal(true),
}) {}

export class GithubDisconnectResponse extends Schema.Class<GithubDisconnectResponse>(
	"GithubDisconnectResponse",
)({
	disconnected: Schema.Boolean,
}) {}

export class GithubDeleteRepositoryResponse extends Schema.Class<GithubDeleteRepositoryResponse>(
	"GithubDeleteRepositoryResponse",
)({
	deleted: Schema.Boolean,
}) {}

export class GithubSetTrackedBranchRequest extends Schema.Class<GithubSetTrackedBranchRequest>(
	"GithubSetTrackedBranchRequest",
)({
	// The single branch to track. Must be one the repo knows about. Changing it
	// wipes the repo's stored commits and re-backfills the new branch.
	trackedBranch: Schema.String,
}) {}

export class GithubSetTrackedBranchResponse extends Schema.Class<GithubSetTrackedBranchResponse>(
	"GithubSetTrackedBranchResponse",
)({
	trackedBranch: Schema.String,
	// True when the change enqueued a historical backfill of the new branch.
	backfillQueued: Schema.Boolean,
}) {}

export class GithubSetCiTracesRequest extends Schema.Class<GithubSetCiTracesRequest>(
	"GithubSetCiTracesRequest",
)({
	enabled: Schema.Boolean,
}) {}

export class GithubSetCiTracesResponse extends Schema.Class<GithubSetCiTracesResponse>(
	"GithubSetCiTracesResponse",
)({
	enabled: Schema.Boolean,
}) {}

export class GithubSetAuditLogRequest extends Schema.Class<GithubSetAuditLogRequest>(
	"GithubSetAuditLogRequest",
)({
	enabled: Schema.Boolean,
}) {}

export class GithubSetAuditLogResponse extends Schema.Class<GithubSetAuditLogResponse>(
	"GithubSetAuditLogResponse",
)({
	enabled: Schema.Boolean,
}) {}

/** Turns the sent audit categories on or off; categories not sent keep their state. */
export class GithubSetAuditCategoriesRequest extends Schema.Class<GithubSetAuditCategoriesRequest>(
	"GithubSetAuditCategoriesRequest",
)({
	categories: GithubAuditCategoryChanges,
}) {}

export class GithubSetAuditCategoriesResponse extends Schema.Class<GithubSetAuditCategoriesResponse>(
	"GithubSetAuditCategoriesResponse",
)({
	categories: GithubAuditCategoryStates,
}) {}

export class GithubSetPrReviewRequest extends Schema.Class<GithubSetPrReviewRequest>(
	"GithubSetPrReviewRequest",
)({
	enabled: Schema.Boolean,
}) {}

export class GithubSetPrReviewResponse extends Schema.Class<GithubSetPrReviewResponse>(
	"GithubSetPrReviewResponse",
)({
	enabled: Schema.Boolean,
}) {}

export class GithubSetPrReviewManyRequest extends Schema.Class<GithubSetPrReviewManyRequest>(
	"GithubSetPrReviewManyRequest",
)({
	repositoryIds: Schema.NonEmptyArray(VcsRepositoryId).check(Schema.isMaxLength(500)),
	enabled: Schema.Boolean,
}) {}

export class GithubSetPrReviewManyResponse extends Schema.Class<GithubSetPrReviewManyResponse>(
	"GithubSetPrReviewManyResponse",
)({
	/** The repositories that changed; already-set, removed and unknown ones are left out. */
	repositoryIds: Schema.Array(VcsRepositoryId),
	enabled: Schema.Boolean,
}) {}

export class GithubPrReviewConfigRequest extends Schema.Class<GithubPrReviewConfigRequest>(
	"GithubPrReviewConfigRequest",
)({
	config: PrReviewRepositoryConfig,
}) {}

export class GithubPrReviewConfigResponse extends Schema.Class<GithubPrReviewConfigResponse>(
	"GithubPrReviewConfigResponse",
)({
	config: PrReviewRepositoryConfig,
}) {}

export class GithubPrReviewSettingsRequest extends Schema.Class<GithubPrReviewSettingsRequest>(
	"GithubPrReviewSettingsRequest",
)({
	settings: PrReviewOrgSettings,
}) {}

export class GithubPrReviewSettingsResponse extends Schema.Class<GithubPrReviewSettingsResponse>(
	"GithubPrReviewSettingsResponse",
)({
	settings: PrReviewOrgSettings,
}) {}

/** Ceiling on `vcsPullRequests`, matching one provider page. */
export const VCS_PULL_REQUESTS_MAX_LIMIT = 100
/** What the picker asks for when it does not say. */
export const VCS_PULL_REQUESTS_DEFAULT_LIMIT = 50

/**
 * Recent pull requests in one connected repository — the options the attach-a-PR
 * picker lists. Read straight from the provider, never persisted: a stale PR
 * state in a picker is worse than a slightly slower one.
 */
export class VcsPullRequestsResponse extends Schema.Class<VcsPullRequestsResponse>("VcsPullRequestsResponse")(
	{
		repository: Schema.String,
		pullRequests: Schema.Array(PullRequestSummary),
	},
) {}

/**
 * A resolved commit for the commit-SHA hover card, from any connected VCS provider. `resolved`
 * tells a DB hit ("stored") from a provider fetch ("fetched"), for diagnostics only.
 */
export class VcsCommitDetailResponse extends Schema.Class<VcsCommitDetailResponse>("VcsCommitDetailResponse")(
	{
		provider: VcsProviderId,
		sha: GitCommitSha,
		message: Schema.String,
		authorName: Schema.NullOr(Schema.String),
		authorEmail: Schema.NullOr(Schema.String),
		authorLogin: Schema.NullOr(Schema.String),
		authorAvatarUrl: Schema.NullOr(Schema.String),
		authoredAt: Schema.NullOr(Schema.Number),
		committedAt: Schema.Number,
		htmlUrl: Schema.String,
		repoFullName: Schema.String,
		resolved: Schema.Literals(["stored", "fetched"]),
	},
) {}

/**
 * Bulk sibling of VcsCommitDetailResponse, for list views that show one deploy
 * per row. Unresolvable SHAs are absent from `commits` rather than raising —
 * the caller matches by `sha` and falls back to rendering the raw reference.
 */
export class VcsCommitDetailsResponse extends Schema.Class<VcsCommitDetailsResponse>(
	"VcsCommitDetailsResponse",
)({
	commits: Schema.Array(VcsCommitDetailResponse),
}) {}

/** Upper bound on SHAs per bulk commit lookup — one page of a list view. */
export const VCS_COMMIT_DETAILS_MAX_SHAS = 50

/** Upper bound on `base..head` pairs per commit-range lookup, and on commits listed per range. */
export const VCS_COMMIT_RANGES_MAX = 50
export const VCS_COMMIT_RANGE_COMMITS_MAX = 100

/**
 * What shipped between two deploys: the stored commits after `base` up to and
 * including `head` on one repo's tracked branch. `unavailable` when either end is
 * not a stored commit of the same repo (a short sha, a tag, an untracked branch).
 */
export class VcsCommitRangeResponse extends Schema.Class<VcsCommitRangeResponse>("VcsCommitRangeResponse")({
	base: Schema.String,
	head: Schema.String,
	status: Schema.Literals(["resolved", "unavailable"]),
	repoFullName: Schema.String,
	totalCount: Schema.Number,
	commits: Schema.Array(VcsCommitDetailResponse),
	/** True when `totalCount` is a lower bound. */
	truncated: Schema.Boolean,
}) {}

export class VcsCommitRangesResponse extends Schema.Class<VcsCommitRangesResponse>("VcsCommitRangesResponse")(
	{
		ranges: Schema.Array(VcsCommitRangeResponse),
	},
) {}

/** Rows one read of the Google Cloud resource inventory returns. */
export const GCP_RESOURCES_LIMIT = 500

/** One Cloud Asset Inventory entry in the scope of a Google Cloud connector. */
export const GcpResource = Schema.Struct({
	/** Full resource name: `//run.googleapis.com/projects/p/locations/l/services/s`. */
	name: Schema.String,
	assetType: Schema.String,
	projectId: Schema.String,
	location: Schema.NullOr(Schema.String),
	displayName: Schema.NullOr(Schema.String),
	state: Schema.NullOr(Schema.String),
	labels: Schema.Record(Schema.String, Schema.String),
	/** A Cloud SQL instance's settings; null for every other type, and until the sync reads them. */
	details: Schema.NullOr(GcpCloudSqlSettings),
})
export type GcpResource = typeof GcpResource.Type

export class GcpResourcesResponse extends Schema.Class<GcpResourcesResponse>("GcpResourcesResponse")({
	/** The first `GCP_RESOURCES_LIMIT` resources matching the filter, by asset type and name. */
	resources: Schema.Array(GcpResource),
	/** How many resources match the filter. */
	total: Schema.Number,
	/** The whole inventory by asset type: the type filter's options, and the project count. */
	types: Schema.Array(Schema.Struct({ assetType: Schema.String, count: Schema.Number })),
	/** Every project with a resource: the project filter's options. */
	projects: Schema.Array(Schema.String),
}) {}

const GcpResourceFilterValue = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))

export class RailwayEnvironmentStatus extends Schema.Class<RailwayEnvironmentStatus>(
	"RailwayEnvironmentStatus",
)({
	projectId: Schema.String,
	projectName: Schema.String,
	environmentId: Schema.String,
	environmentName: Schema.String,
	serviceCount: Schema.Number,
	enabled: Schema.Boolean,
	lastSyncedAt: Schema.NullOr(Schema.Number),
	lastError: Schema.NullOr(Schema.String),
}) {}

/** Connection state of the Railway metrics integration (token-based, one per org). */
export class RailwayIntegrationStatus extends Schema.Class<RailwayIntegrationStatus>(
	"RailwayIntegrationStatus",
)({
	connected: Schema.Boolean,
	workspaceNames: Schema.NullOr(Schema.String),
	connectedByUserId: Schema.NullOr(UserId),
	connectedAt: Schema.NullOr(Schema.Number),
	/** True when Railway rejected the stored token; polling is paused until a new one is saved. */
	authFailed: Schema.Boolean,
	lastSyncedAt: Schema.NullOr(Schema.Number),
	lastError: Schema.NullOr(Schema.String),
	environments: Schema.Array(RailwayEnvironmentStatus),
}) {}

export class RailwayConnectRequest extends Schema.Class<RailwayConnectRequest>("RailwayConnectRequest")({
	token: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(8), Schema.isMaxLength(512)),
}) {}

export class RailwayDisconnectResponse extends Schema.Class<RailwayDisconnectResponse>(
	"RailwayDisconnectResponse",
)({
	disconnected: Schema.Boolean,
}) {}

/** Connection state of the Fleet integration (one server per org, read with an API token). */
/**
 * How Maple names a Fleet server everywhere (card, inventory, audit log): the organization it
 * reports, trimmed, else its host.
 */
export const fleetServerName = (server: {
	readonly organizationName: string | null
	readonly baseUrl: string
}): string => {
	const name = server.organizationName === null ? "" : Str.trim(server.organizationName)
	if (!Str.isEmpty(name)) return name
	return URL.canParse(server.baseUrl) ? new URL(server.baseUrl).host : server.baseUrl
}

export class FleetIntegrationStatus extends Schema.Class<FleetIntegrationStatus>("FleetIntegrationStatus")({
	connected: Schema.Boolean,
	/** The server's base URL as stored. */
	baseUrl: Schema.NullOr(Schema.String),
	organizationName: Schema.NullOr(Schema.String),
	apiUserName: Schema.NullOr(Schema.String),
	/** The token user's global role in Fleet (`observer`, `admin`, ...). */
	apiUserRole: Schema.NullOr(Schema.String),
	serverVersion: Schema.NullOr(Schema.String),
	/** `free` or `premium`. */
	licenseTier: Schema.NullOr(Schema.String),
	connectedByUserId: Schema.NullOr(UserId),
	connectedAt: Schema.NullOr(Schema.Number),
	/** True when Fleet rejected the stored token; polling is paused until a new one is saved. */
	authFailed: Schema.Boolean,
	lastSyncedAt: Schema.NullOr(Schema.Number),
	lastError: Schema.NullOr(Schema.String),
}) {}

export class FleetConnectRequest extends Schema.Class<FleetConnectRequest>("FleetConnectRequest")({
	url: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(4), Schema.isMaxLength(2048)),
	token: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(8), Schema.isMaxLength(2048)),
}) {}

export class FleetDisconnectResponse extends Schema.Class<FleetDisconnectResponse>("FleetDisconnectResponse")(
	{
		disconnected: Schema.Boolean,
	},
) {}

export const VercelProjectScope = Schema.Literals(["all", "some"])
export type VercelProjectScope = typeof VercelProjectScope.Type

export const VercelDrainStatusValue = Schema.Literals([
	"enabled",
	"disabled",
	"errored",
	"missing",
	"unknown",
])
export type VercelDrainStatusValue = typeof VercelDrainStatusValue.Type

/** What the last check of one drain found (stored on the connection row). */
export const VercelDrainState = Schema.Struct({
	status: VercelDrainStatusValue,
	lastError: Schema.NullOr(Schema.String),
})
export type VercelDrainState = typeof VercelDrainState.Type

const VercelProjectIds = Schema.Array(
	Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
).check(Schema.isMaxLength(500))
const VercelSamplingRate = Schema.Number.check(
	Schema.isGreaterThanOrEqualTo(0.01),
	Schema.isLessThanOrEqualTo(1),
)
/** Trimmed on decode: a pasted token often carries a trailing newline. */
const VercelToken = Schema.Trim.check(Schema.isMinLength(8), Schema.isMaxLength(512))
const VercelTeamId = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(128))

export class VercelTeam extends Schema.Class<VercelTeam>("VercelTeam")({
	id: Schema.String,
	slug: Schema.String,
	name: Schema.String,
	/** Vercel's `billing.plan` (`hobby`, `pro`, `enterprise`) when the lookup read it; drains need Pro or Enterprise. */
	plan: Schema.optionalKey(Schema.NullOr(Schema.String)),
}) {}

export class VercelDrainStatus extends Schema.Class<VercelDrainStatus>("VercelDrainStatus")({
	/** Null when the drain is missing on Vercel and could not be re-created. */
	id: Schema.NullOr(Schema.String),
	status: VercelDrainStatusValue,
	lastError: Schema.NullOr(Schema.String),
}) {}

export class VercelDeploymentSummary extends Schema.Class<VercelDeploymentSummary>("VercelDeploymentSummary")(
	{
		id: Schema.String,
		projectId: Schema.String,
		url: Schema.String,
		target: Schema.NullOr(Schema.String),
		/** Vercel's `readyState`: `READY`, `ERROR`, `CANCELED`, `BUILDING`, `QUEUED`, … */
		state: Schema.String,
		branch: Schema.NullOr(Schema.String),
		commitSha: Schema.NullOr(Schema.String),
		commitMessage: Schema.NullOr(Schema.String),
		creator: Schema.NullOr(Schema.String),
		createdAt: Schema.Number,
		/** When the build started; with `readyAt`, the build's duration. */
		buildingAt: Schema.NullOr(Schema.Number),
		readyAt: Schema.NullOr(Schema.Number),
		/** Why an `ERROR` or `CANCELED` deployment stopped, as Vercel reports it. */
		errorCode: Schema.NullOr(Schema.String),
		errorMessage: Schema.NullOr(Schema.String),
		inspectorUrl: Schema.NullOr(Schema.String),
	},
) {}

export class VercelProjectStatus extends Schema.Class<VercelProjectStatus>("VercelProjectStatus")({
	id: Schema.String,
	name: Schema.String,
	framework: Schema.NullOr(Schema.String),
	/** Whether the drains forward this project (scope `all`, or listed in `projectIds`). */
	forwarded: Schema.Boolean,
	productionDeployment: Schema.NullOr(VercelDeploymentSummary),
	latestDeployment: Schema.NullOr(VercelDeploymentSummary),
}) {}

/** Connection state of the Vercel integration (token-based, one team per org). */
export class VercelIntegrationStatus extends Schema.Class<VercelIntegrationStatus>("VercelIntegrationStatus")(
	{
		connected: Schema.Boolean,
		team: Schema.NullOr(VercelTeam),
		projectScope: VercelProjectScope,
		projectIds: Schema.Array(Schema.String),
		samplingRate: Schema.Number,
		logsEnabled: Schema.Boolean,
		tracesEnabled: Schema.Boolean,
		aiGatewayEnabled: Schema.Boolean,
		speedInsightsEnabled: Schema.Boolean,
		webAnalyticsEnabled: Schema.Boolean,
		auditLogEnabled: Schema.Boolean,
		drains: Schema.Struct({
			logs: Schema.NullOr(VercelDrainStatus),
			traces: Schema.NullOr(VercelDrainStatus),
			aiGateway: Schema.NullOr(VercelDrainStatus),
			speedInsights: Schema.NullOr(VercelDrainStatus),
			webAnalytics: Schema.NullOr(VercelDrainStatus),
			auditLog: Schema.NullOr(VercelDrainStatus),
		}),
		projects: Schema.Array(VercelProjectStatus),
		/** True when Vercel rejected the stored token; polling is paused until a new one is saved. */
		authFailed: Schema.Boolean,
		connectedAt: Schema.NullOr(Schema.Number),
		lastSuccessAt: Schema.NullOr(Schema.Number),
		lastError: Schema.NullOr(Schema.String),
	},
) {}

export class VercelDiscoverRequest extends Schema.Class<VercelDiscoverRequest>("VercelDiscoverRequest")({
	token: VercelToken,
	teamId: Schema.optionalKey(VercelTeamId),
}) {}

export class VercelDiscoverResponse extends Schema.Class<VercelDiscoverResponse>("VercelDiscoverResponse")({
	teams: Schema.Array(VercelTeam),
	/** Projects of the requested team, or of the only team; empty when the team is ambiguous. */
	projects: Schema.Array(
		Schema.Struct({ id: Schema.String, name: Schema.String, framework: Schema.NullOr(Schema.String) }),
	),
}) {}

export class VercelConnectRequest extends Schema.Class<VercelConnectRequest>("VercelConnectRequest")({
	token: VercelToken,
	teamId: VercelTeamId,
	projectScope: VercelProjectScope,
	projectIds: VercelProjectIds,
	samplingRate: VercelSamplingRate,
	logsEnabled: Schema.Boolean,
	tracesEnabled: Schema.Boolean,
	/** Absent from older clients; treated as true. */
	aiGatewayEnabled: Schema.optionalKey(Schema.Boolean),
	/** Opt-in drains; absent is false. */
	speedInsightsEnabled: Schema.optionalKey(Schema.Boolean),
	webAnalyticsEnabled: Schema.optionalKey(Schema.Boolean),
	auditLogEnabled: Schema.optionalKey(Schema.Boolean),
}) {}

export class VercelSettingsRequest extends Schema.Class<VercelSettingsRequest>("VercelSettingsRequest")({
	projectScope: Schema.optionalKey(VercelProjectScope),
	projectIds: Schema.optionalKey(VercelProjectIds),
	samplingRate: Schema.optionalKey(VercelSamplingRate),
	logsEnabled: Schema.optionalKey(Schema.Boolean),
	tracesEnabled: Schema.optionalKey(Schema.Boolean),
	aiGatewayEnabled: Schema.optionalKey(Schema.Boolean),
	speedInsightsEnabled: Schema.optionalKey(Schema.Boolean),
	webAnalyticsEnabled: Schema.optionalKey(Schema.Boolean),
	auditLogEnabled: Schema.optionalKey(Schema.Boolean),
}) {}

export class VercelDisconnectResponse extends Schema.Class<VercelDisconnectResponse>(
	"VercelDisconnectResponse",
)({
	disconnected: Schema.Boolean,
	/** False when a drain could not be deleted on Vercel; remove it in the team's drain settings. */
	drainsRemoved: Schema.Boolean,
}) {}

export const VERCEL_DEPLOYMENTS_MAX_LIMIT = 50

export class VercelDeploymentsResponse extends Schema.Class<VercelDeploymentsResponse>(
	"VercelDeploymentsResponse",
)({
	deployments: Schema.Array(VercelDeploymentSummary),
}) {}

/** One project discovered under the connected Supabase organization. */
export class SupabaseProjectStatus extends Schema.Class<SupabaseProjectStatus>("SupabaseProjectStatus")({
	ref: SupabaseProjectRef,
	name: Schema.String,
	region: Schema.String,
	/** Supabase's lifecycle status as reported, e.g. `ACTIVE_HEALTHY` or `INACTIVE`. */
	status: Schema.String,
	metricsEnabled: Schema.Boolean,
	/** Logs arrive through a Supabase log drain Maple created (opt-in; excludes `logsEnabled`). */
	logDrainEnabled: Schema.Boolean,
	/** Why an enabled drain is not delivering (removed in Supabase, its source deleted). */
	logDrainError: Schema.NullOr(Schema.String),
	/** The token source the managed drain sends as. */
	logDrainSourceId: Schema.NullOr(SourceId),
	/** Every drain on the project at the last discovery, including ones set up outside Maple. */
	logDrains: Schema.Array(SupabaseLogDrainSummary),
	/** When `logDrains` was last listed; null when it never was (or the listing keeps failing). */
	logDrainsCheckedAt: Schema.NullOr(Schema.Number),
	/** Whether Maple polls this project's logs (opt-in). */
	logsEnabled: Schema.Boolean,
	logsLastPolledAt: Schema.NullOr(Schema.Number),
	/** The last logs poll's error, cleared by the next good poll. */
	logsError: Schema.NullOr(Schema.String),
	lastSeenAt: Schema.Number,
}) {}

export class SupabaseOrganizationSummary extends Schema.Class<SupabaseOrganizationSummary>(
	"SupabaseOrganizationSummary",
)({
	id: Schema.String,
	slug: Schema.String,
	name: Schema.String,
}) {}

/** Connection state of the Supabase integration (Management API OAuth, one organization per org). */
export class SupabaseIntegrationStatus extends Schema.Class<SupabaseIntegrationStatus>(
	"SupabaseIntegrationStatus",
)({
	/** False when this Maple deployment has no Supabase OAuth app configured. */
	configured: Schema.Boolean,
	connected: Schema.Boolean,
	organization: Schema.NullOr(SupabaseOrganizationSummary),
	connectedByUserId: Schema.NullOr(UserId),
	connectedAt: Schema.NullOr(Schema.Number),
	/** True when Supabase rejected the grant; discovery stops until the org reconnects. */
	revoked: Schema.Boolean,
	lastDiscoveryAt: Schema.NullOr(Schema.Number),
	lastDiscoveryError: Schema.NullOr(Schema.String),
	/** Projects currently present in the organization, by name. */
	projects: Schema.Array(SupabaseProjectStatus),
}) {}

export class SupabaseConnectRequest extends Schema.Class<SupabaseConnectRequest>("SupabaseConnectRequest")({
	returnTo: Schema.optionalKey(IntegrationReturnPath),
}) {}

export class SupabaseConnectResponse extends Schema.Class<SupabaseConnectResponse>("SupabaseConnectResponse")(
	{
		redirectUrl: Schema.String,
		state: Schema.String,
	},
) {}

/** Per-project switches. `logDrainEnabled` creates or deletes a log drain at Supabase. */
export class SupabaseProjectUpdateRequest extends Schema.Class<SupabaseProjectUpdateRequest>(
	"SupabaseProjectUpdateRequest",
)({
	metricsEnabled: Schema.optionalKey(Schema.Boolean),
	logsEnabled: Schema.optionalKey(Schema.Boolean),
	logDrainEnabled: Schema.optionalKey(Schema.Boolean),
}) {}

export class SupabaseDisconnectResponse extends Schema.Class<SupabaseDisconnectResponse>(
	"SupabaseDisconnectResponse",
)({
	disconnected: Schema.Boolean,
}) {}

export class SupabaseAdvisorsByLevel extends Schema.Class<SupabaseAdvisorsByLevel>("SupabaseAdvisorsByLevel")(
	{
		error: Schema.Array(SupabaseAdvisorLint),
		warn: Schema.Array(SupabaseAdvisorLint),
		info: Schema.Array(SupabaseAdvisorLint),
	},
) {}

/**
 * A project's polled advisors (hourly) and slowest statements (every 15 minutes). A null
 * `*CheckedAt` means never polled; an `*Error` is the last poll's failure, with the previous
 * good result kept beside it.
 */
export class SupabaseProjectInsights extends Schema.Class<SupabaseProjectInsights>("SupabaseProjectInsights")(
	{
		projectRef: SupabaseProjectRef,
		advisors: SupabaseAdvisorsByLevel,
		advisorsCheckedAt: Schema.NullOr(Schema.Number),
		advisorsError: Schema.NullOr(Schema.String),
		/** Top 10 by total execution time since the project's stats were last reset. */
		topQueries: Schema.Array(SupabaseTopQuery),
		queriesCheckedAt: Schema.NullOr(Schema.Number),
		queriesError: Schema.NullOr(Schema.String),
	},
) {}

export class IntegrationsForbiddenError extends HttpTaggedError<IntegrationsForbiddenError>()(
	"@maple/http/errors/IntegrationsForbiddenError",
	{
		message: Schema.String,
	},
	{
		status: 403,
		code: "integration_forbidden",
		title: "Permission required",
		retry: "never",
		recovery: "request_access",
		exposure: "public_message",
	},
) {}

export class IntegrationsValidationError extends HttpTaggedError<IntegrationsValidationError>()(
	"@maple/http/errors/IntegrationsValidationError",
	{
		message: Schema.String,
	},
	{
		status: 400,
		code: "integration_request_invalid",
		title: "Invalid integration request",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/** The provider refused a feature the connected account's plan does not include. */
export class IntegrationsPlanRequiredError extends HttpTaggedError<IntegrationsPlanRequiredError>()(
	"@maple/http/errors/IntegrationsPlanRequiredError",
	{
		message: Schema.String,
	},
	{
		status: 402,
		code: "integration_plan_required",
		title: "Provider plan required",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/** Maple cannot start an integration because its server-side configuration is incomplete. */
export class IntegrationsConfigurationError extends HttpTaggedError<IntegrationsConfigurationError>()(
	"@maple/http/errors/IntegrationsConfigurationError",
	{
		message: Schema.String,
	},
	{
		status: 503,
		code: "integration_not_configured",
		title: "Integration is not configured",
		message: "This integration is not configured in Maple. Contact support.",
		retry: "never",
		recovery: "contact_support",
		exposure: "redacted",
	},
) {}

export class IntegrationsNotConnectedError extends HttpTaggedError<IntegrationsNotConnectedError>()(
	"@maple/http/errors/IntegrationsNotConnectedError",
	{
		message: Schema.String,
	},
	{
		status: 409,
		code: "integration_not_connected",
		title: "Integration not connected",
		retry: "never",
		recovery: "reconnect",
		exposure: "public_message",
	},
) {}

/** The org's grant moved to another account (or was revoked) while a write was checked against it. */
export class IntegrationsConnectionChangedError extends HttpTaggedError<IntegrationsConnectionChangedError>()(
	"@maple/http/errors/IntegrationsConnectionChangedError",
	{
		message: Schema.String,
	},
	{
		status: 409,
		code: "integration_connection_changed",
		title: "Integration connection changed",
		retry: "never",
		recovery: "refresh",
		exposure: "public_message",
	},
) {}

export class IntegrationsRevokedError extends HttpTaggedError<IntegrationsRevokedError>()(
	"@maple/http/errors/IntegrationsRevokedError",
	{
		message: Schema.String,
	},
	{
		status: 401,
		code: "integration_authorization_revoked",
		title: "Integration authorization revoked",
		message: "The integration authorization was revoked. Reconnect and try again.",
		retry: "never",
		recovery: "reconnect",
		exposure: "redacted",
	},
) {}

export class IntegrationsUpstreamError extends HttpTaggedError<IntegrationsUpstreamError>()(
	"@maple/http/errors/IntegrationsUpstreamError",
	{
		message: Schema.String,
		status: Schema.optionalKey(Schema.Number),
		cause: Schema.optionalKey(Schema.Defect()),
	},
	{
		status: 502,
		code: "integration_upstream_error",
		title: "Integration provider is unavailable",
		message: "The integration provider could not complete the request.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

export class IntegrationsPersistenceError extends HttpTaggedError<IntegrationsPersistenceError>()(
	"@maple/http/errors/IntegrationsPersistenceError",
	{
		message: Schema.String,
	},
	{
		status: 503,
		code: "integration_persistence_unavailable",
		title: "Integrations are temporarily unavailable",
		message: "Integrations are temporarily unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

/**
 * Named neither a connector nor a workspace Maple knows about — the id in the
 * path does not resolve. One error for both because they answer the same way:
 * the caller has to name something that exists.
 */
export class IntegrationsNotFoundError extends HttpTaggedError<IntegrationsNotFoundError>()(
	"@maple/http/errors/IntegrationsNotFoundError",
	{
		message: Schema.String,
	},
	{
		status: 404,
		code: "integration_not_found",
		title: "Integration not found",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/** The organization already has a connector for this Google Cloud project, folder or organization. */
export class GcpScopeAlreadyConnectedError extends HttpTaggedError<GcpScopeAlreadyConnectedError>()(
	"@maple/http/errors/GcpScopeAlreadyConnectedError",
	{
		scopeType: GcpScopeType,
		scopeId: Schema.Union([GcpProjectId, GcpResourceNumber]),
		message: Schema.String,
	},
	{
		status: 409,
		code: "gcp_scope_already_connected",
		title: "Already connected",
		param: "scope_id",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/** Metrics were requested on a deployment that has no Google identity to collect them with. */
export class GcpMetricsUnavailableError extends HttpTaggedError<GcpMetricsUnavailableError>()(
	"@maple/http/errors/GcpMetricsUnavailableError",
	{
		message: Schema.String,
	},
	{
		status: 409,
		code: "gcp_metrics_unavailable",
		title: "Metrics collection is not available",
		param: "metrics_enabled",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

/** The organization already has a connection for this AWS account. */
export class AwsAccountAlreadyConnectedError extends HttpTaggedError<AwsAccountAlreadyConnectedError>()(
	"@maple/http/errors/AwsAccountAlreadyConnectedError",
	{
		accountId: AwsAccountId,
		message: Schema.String,
	},
	{
		status: 409,
		code: "aws_account_already_connected",
		title: "Already connected",
		param: "account_id",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/** This Maple deployment has no AWS identity to assume customer roles with. */
export class AwsIntegrationUnavailableError extends HttpTaggedError<AwsIntegrationUnavailableError>()(
	"@maple/http/errors/AwsIntegrationUnavailableError",
	{
		message: Schema.String,
	},
	{
		status: 409,
		code: "aws_integration_unavailable",
		title: "AWS is not available",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

/** Connected or not; `null` when that provider's lookup failed, so one failure leaves the rest. */
const ProviderConnected = Schema.NullOr(Schema.Boolean)

/** The sidebar's infra surfaces in one read: the presence probe and every provider's status. */
export class InfraSurfacesResponse extends Schema.Class<InfraSurfacesResponse>("InfraSurfacesResponse")({
	/** The surfaces that reported in the window; `null` when the probe failed. */
	surfaces: Schema.NullOr(Schema.Array(InfraSurfaceLiteral)),
	integrations: Schema.Struct({
		cloudflare: ProviderConnected,
		railway: ProviderConnected,
		vercel: ProviderConnected,
		planetscale: ProviderConnected,
		gcp: ProviderConnected,
		supabase: ProviderConnected,
		aws: ProviderConnected,
	}),
}) {}

/**
 * Dashboard control surface for the integrations and VCS lookups; session-only, absent from the
 * public docs. OAuth callbacks and webhook receivers are raw `/api/...` routers: providers store those URLs.
 */
export class IntegrationsApiGroup extends HttpApiGroup.make("integrations")
	.add(
		HttpApiEndpoint.get("linearStatus", "/linear/status", {
			success: LinearIntegrationStatus,
			error: IntegrationsPersistenceError,
		}),
	)
	.add(
		HttpApiEndpoint.post("linearStart", "/linear/start", {
			payload: LinearStartConnectRequest,
			success: LinearStartConnectResponse,
			error: [
				IntegrationsForbiddenError,
				IntegrationsValidationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}),
	)
	.add(
		HttpApiEndpoint.get("linearTeams", "/linear/teams", {
			success: LinearTeamsListResponse,
			error: [
				IntegrationsForbiddenError,
				IntegrationsValidationError,
				IntegrationsNotConnectedError,
				IntegrationsRevokedError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}).annotate(EndpointAccess, handlerChecks("alerts:manage", "integrations:manage")),
	)
	.add(
		// Read by the next delivery; nothing is set up in Linear for them.
		HttpApiEndpoint.patch("linearFeatures", "/linear/features", {
			payload: LinearFeatureSettingsRequest,
			success: LinearIntegrationStatus,
			error: [IntegrationsForbiddenError, IntegrationsNotConnectedError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.delete("linearDisconnect", "/linear", {
			success: LinearDisconnectResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.get("searchConsoleStatus", "/google-search-console/status", {
			success: SearchConsoleIntegrationStatus,
			error: IntegrationsPersistenceError,
		}),
	)
	.add(
		HttpApiEndpoint.post("searchConsoleStart", "/google-search-console/start", {
			payload: SearchConsoleStartConnectRequest,
			success: SearchConsoleStartConnectResponse,
			error: [IntegrationsForbiddenError, IntegrationsConfigurationError, IntegrationsPersistenceError],
		}),
	)
	.add(
		// Live from Google: the connected account's properties, merged with the saved choice.
		HttpApiEndpoint.get("searchConsoleSites", "/google-search-console/sites", {
			success: SearchConsoleAvailableSitesResponse,
			error: [
				IntegrationsForbiddenError,
				IntegrationsNotConnectedError,
				IntegrationsRevokedError,
				IntegrationsValidationError,
				IntegrationsConfigurationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}).annotate(EndpointAccess, handlerChecks("integrations:manage")),
	)
	.add(
		HttpApiEndpoint.put("searchConsoleSaveSites", "/google-search-console/sites", {
			payload: SearchConsoleSaveSitesRequest,
			success: SearchConsoleIntegrationStatus,
			error: [
				IntegrationsForbiddenError,
				IntegrationsNotConnectedError,
				IntegrationsConnectionChangedError,
				IntegrationsRevokedError,
				IntegrationsValidationError,
				IntegrationsConfigurationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}),
	)
	.add(
		HttpApiEndpoint.delete("searchConsoleDisconnect", "/google-search-console", {
			success: SearchConsoleDisconnectResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		// Bounded first import of the saved properties, run on demand right after a save.
		HttpApiEndpoint.post("searchConsolePrime", "/google-search-console/prime", {
			success: SearchConsolePrimeResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.post("infraSurfaces", "/infra-surfaces", {
			payload: InfraPresenceRequest,
			success: InfraSurfacesResponse,
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.get("cloudflareStatus", "/cloudflare/status", {
			success: CloudflareIntegrationStatus,
			error: IntegrationsPersistenceError,
		}),
	)
	.add(
		HttpApiEndpoint.get("cloudflareUsage", "/cloudflare/usage", {
			success: CloudflareUsageResponse,
			error: IntegrationsPersistenceError,
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.post("cloudflareTopTraffic", "/cloudflare/top-traffic", {
			payload: CloudflareTopTrafficRequest,
			success: CloudflareTopTrafficResponse,
			error: [
				IntegrationsNotConnectedError,
				IntegrationsValidationError,
				IntegrationsRevokedError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.post("cloudflareStart", "/cloudflare/start", {
			payload: CloudflareStartConnectRequest,
			success: CloudflareStartConnectResponse,
			error: [
				IntegrationsForbiddenError,
				IntegrationsValidationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}),
	)
	.add(
		HttpApiEndpoint.put("cloudflareZoneSettings", "/cloudflare/zones", {
			payload: CloudflareZoneSettingsRequest,
			success: CloudflareIntegrationStatus,
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsPersistenceError],
		}),
	)
	.add(
		// The next poll reads the switches; nothing is set up at Cloudflare for them.
		HttpApiEndpoint.patch("cloudflareFeatures", "/cloudflare/features", {
			payload: CloudflareFeatureSettingsRequest,
			success: CloudflareIntegrationStatus,
			error: [IntegrationsForbiddenError, IntegrationsNotConnectedError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.delete("cloudflareDisconnect", "/cloudflare", {
			success: CloudflareDisconnectResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		// Bounded discovery + first-window poll, run on demand right after a connect.
		HttpApiEndpoint.post("cloudflarePrime", "/cloudflare/prime", {
			success: CloudflarePrimeResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		// The org's polled Hyperdrive config inventory — consumed by the service map to
		// resolve which origin database (e.g. PlanetScale) sits behind the Hyperdrive node.
		HttpApiEndpoint.get("cloudflareHyperdrives", "/cloudflare/hyperdrive", {
			success: CloudflareHyperdrivesResponse,
			error: IntegrationsPersistenceError,
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.get("railwayStatus", "/railway/status", {
			success: RailwayIntegrationStatus,
			error: IntegrationsPersistenceError,
		}),
	)
	.add(
		// Validates the token against Railway (discovery + a metrics probe) before storing it.
		HttpApiEndpoint.put("railwayConnect", "/railway", {
			payload: RailwayConnectRequest,
			success: RailwayIntegrationStatus,
			error: [
				IntegrationsForbiddenError,
				IntegrationsValidationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}),
	)
	.add(
		// Polls now instead of waiting for the 5-minute cron; returns the refreshed status.
		HttpApiEndpoint.post("railwaySync", "/railway/sync", {
			success: RailwayIntegrationStatus,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.delete("railwayDisconnect", "/railway", {
			success: RailwayDisconnectResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.get("fleetStatus", "/fleet/status", {
			success: FleetIntegrationStatus,
			error: IntegrationsPersistenceError,
		}),
	)
	.add(
		// Checks the token against the server (its user, version and settings) before storing it.
		HttpApiEndpoint.put("fleetConnect", "/fleet", {
			payload: FleetConnectRequest,
			success: FleetIntegrationStatus,
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.delete("fleetDisconnect", "/fleet", {
			success: FleetDisconnectResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.get("supabaseStatus", "/supabase/status", {
			success: SupabaseIntegrationStatus,
			error: IntegrationsPersistenceError,
		}),
	)
	.add(
		// Starts the Management API OAuth flow (PKCE); the callback binds the granted organization.
		HttpApiEndpoint.post("supabaseConnect", "/supabase/connect", {
			payload: SupabaseConnectRequest,
			success: SupabaseConnectResponse,
			error: [IntegrationsForbiddenError, IntegrationsConfigurationError, IntegrationsPersistenceError],
		}),
	)
	.add(
		// Runs project discovery now instead of waiting for the hourly cron.
		HttpApiEndpoint.post("supabaseSync", "/supabase/sync", {
			success: SupabaseIntegrationStatus,
			error: [IntegrationsForbiddenError, IntegrationsNotConnectedError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.patch("supabaseUpdateProject", "/supabase/projects/:ref", {
			params: { ref: SupabaseProjectRef },
			payload: SupabaseProjectUpdateRequest,
			success: SupabaseIntegrationStatus,
			error: [
				IntegrationsForbiddenError,
				IntegrationsNotFoundError,
				IntegrationsNotConnectedError,
				IntegrationsRevokedError,
				IntegrationsPlanRequiredError,
				IntegrationsValidationError,
				IntegrationsConfigurationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}),
	)
	.add(
		// Query insights are the project's query telemetry.
		HttpApiEndpoint.get("supabaseProjectInsights", "/supabase/projects/:ref/insights", {
			params: { ref: SupabaseProjectRef },
			success: SupabaseProjectInsights,
			error: [IntegrationsNotFoundError, IntegrationsPersistenceError],
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.delete("supabaseDisconnect", "/supabase", {
			success: SupabaseDisconnectResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.get("vercelStatus", "/vercel/status", {
			success: VercelIntegrationStatus,
			error: IntegrationsPersistenceError,
		}),
	)
	.add(
		// Lists the teams a pasted token sees, and one team's projects, before anything is stored.
		HttpApiEndpoint.post("vercelDiscover", "/vercel/discover", {
			payload: VercelDiscoverRequest,
			success: VercelDiscoverResponse,
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsUpstreamError],
		}),
	)
	.add(
		// Validates the token, creates the drains on the team, stores the token and syncs once.
		HttpApiEndpoint.put("vercelConnect", "/vercel", {
			payload: VercelConnectRequest,
			success: VercelIntegrationStatus,
			error: [
				IntegrationsForbiddenError,
				IntegrationsValidationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}),
	)
	.add(
		// Saves what the drains forward and re-applies them on Vercel.
		HttpApiEndpoint.patch("vercelSettings", "/vercel", {
			payload: VercelSettingsRequest,
			success: VercelIntegrationStatus,
			error: [
				IntegrationsForbiddenError,
				IntegrationsNotConnectedError,
				IntegrationsValidationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelSync", "/vercel/sync", {
			success: VercelIntegrationStatus,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.delete("vercelDisconnect", "/vercel", {
			success: VercelDisconnectResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.get("vercelDeployments", "/vercel/deployments", {
			query: Schema.Struct({
				/** The whole team's newest deployments when absent. */
				projectId: Schema.optional(
					Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
				),
				limit: Schema.optional(
					Schema.NumberFromString.check(
						Schema.isInt(),
						Schema.isBetween({ minimum: 1, maximum: VERCEL_DEPLOYMENTS_MAX_LIMIT }),
					),
				),
			}),
			success: VercelDeploymentsResponse,
			error: IntegrationsPersistenceError,
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		// The inventory behind Infrastructure -> Google Cloud. Connectors are public v2
		// (`/v2/integrations/gcp`); only the dashboard reads what they discovered.
		HttpApiEndpoint.get("gcpResources", "/gcp/resources", {
			query: Schema.Struct({
				assetType: Schema.optional(GcpResourceFilterValue),
				projectId: Schema.optional(GcpResourceFilterValue),
				/** The last segment of the resource name: how a workload's page finds its resource. */
				name: Schema.optional(GcpResourceFilterValue),
			}),
			success: GcpResourcesResponse,
			error: IntegrationsPersistenceError,
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.get("githubStatus", "/github/status", {
			success: GithubIntegrationStatus,
			error: IntegrationsPersistenceError,
		}),
	)
	.add(
		// Finishes any OAuth / app-install return for the signed-in caller (see `oauth-return.ts`).
		// Failures come back as an `error` status with display copy, like the old callback page. The
		// handler checks the flow's permission: a chat identity link is the caller's own account.
		HttpApiEndpoint.post("oauthComplete", "/oauth/complete", {
			payload: OAuthCompleteRequest,
			success: OAuthCompleteResponse,
			error: IntegrationsForbiddenError,
		}).annotate(EndpointAccess, handlerChecks("integrations:manage", "devices:connect")),
	)
	.add(
		HttpApiEndpoint.post("githubStart", "/github/start", {
			payload: GithubStartConnectRequest,
			success: GithubStartConnectResponse,
			error: [
				IntegrationsForbiddenError,
				IntegrationsValidationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}),
	)
	.add(
		HttpApiEndpoint.post("githubSelectInstallation", "/github/select", {
			payload: GithubSelectInstallationRequest,
			success: GithubSelectInstallationResponse,
			error: [
				IntegrationsForbiddenError,
				IntegrationsValidationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}),
	)
	.add(
		HttpApiEndpoint.delete("githubDisconnect", "/github", {
			success: GithubDisconnectResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.delete("githubDeleteRepository", "/github/repositories/:repositoryId", {
			params: {
				repositoryId: VcsRepositoryId,
			},
			success: GithubDeleteRepositoryResponse,
			// Validation: a repo can only be deleted once its provider access was
			// removed (status "removed"); deleting an active repo is rejected (400).
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.put("githubSetTrackedBranch", "/github/repositories/:repositoryId/tracked-branch", {
			params: {
				repositoryId: VcsRepositoryId,
			},
			payload: GithubSetTrackedBranchRequest,
			success: GithubSetTrackedBranchResponse,
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsPersistenceError],
		}),
	)
	.add(
		// Org-wide opt-out of CI traces from GitHub Actions. Admin only.
		HttpApiEndpoint.put("githubSetCiTraces", "/github/ci-traces", {
			payload: GithubSetCiTracesRequest,
			success: GithubSetCiTracesResponse,
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsPersistenceError],
		}),
	)
	.add(
		// Org-wide opt-out of GitHub events in the Security audit log. Admin only.
		HttpApiEndpoint.put("githubSetAuditLog", "/github/audit-log", {
			payload: GithubSetAuditLogRequest,
			success: GithubSetAuditLogResponse,
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsPersistenceError],
		}),
	)
	.add(
		// Which GitHub audit categories the org collects. Admin only.
		HttpApiEndpoint.put("githubSetAuditCategories", "/github/audit-categories", {
			payload: GithubSetAuditCategoriesRequest,
			success: GithubSetAuditCategoriesResponse,
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsPersistenceError],
		}),
	)
	.add(
		// Per-repository opt-in to the pull request review. Admin only,
		// like every other write on the integration.
		HttpApiEndpoint.put("githubSetPrReview", "/github/repositories/:repositoryId/pr-review", {
			params: {
				repositoryId: VcsRepositoryId,
			},
			payload: GithubSetPrReviewRequest,
			success: GithubSetPrReviewResponse,
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsPersistenceError],
		}).annotate(EndpointAccess, handlerChecks("code_review:configure", "code_review:auto_approve")),
	)
	.add(
		// The opt-in for several repositories at once, one audit entry per repository changed.
		HttpApiEndpoint.put("githubSetPrReviewMany", "/github/repositories/pr-review", {
			payload: GithubSetPrReviewManyRequest,
			success: GithubSetPrReviewManyResponse,
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsPersistenceError],
		}).annotate(EndpointAccess, handlerChecks("code_review:configure", "code_review:auto_approve")),
	)
	.add(
		// A repository's review settings. Read by any member, written by admins.
		HttpApiEndpoint.get(
			"githubGetPrReviewConfig",
			"/github/repositories/:repositoryId/pr-review/config",
			{
				params: { repositoryId: VcsRepositoryId },
				success: GithubPrReviewConfigResponse,
				error: [
					IntegrationsForbiddenError,
					IntegrationsValidationError,
					IntegrationsPersistenceError,
				],
			},
		),
	)
	.add(
		HttpApiEndpoint.put(
			"githubSetPrReviewConfig",
			"/github/repositories/:repositoryId/pr-review/config",
			{
				params: { repositoryId: VcsRepositoryId },
				payload: GithubPrReviewConfigRequest,
				success: GithubPrReviewConfigResponse,
				error: [
					IntegrationsForbiddenError,
					IntegrationsValidationError,
					IntegrationsPersistenceError,
				],
			},
		).annotate(EndpointAccess, handlerChecks("code_review:configure", "code_review:auto_approve")),
	)
	.add(
		// Organization-wide review settings: the model and the rules every repository inherits. Read by any member, written by admins.
		HttpApiEndpoint.get("githubGetPrReviewSettings", "/github/pr-review/settings", {
			success: GithubPrReviewSettingsResponse,
			error: [IntegrationsForbiddenError, IntegrationsPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.put("githubSetPrReviewSettings", "/github/pr-review/settings", {
			payload: GithubPrReviewSettingsRequest,
			success: GithubPrReviewSettingsResponse,
			error: [IntegrationsForbiddenError, IntegrationsValidationError, IntegrationsPersistenceError],
		}).annotate(EndpointAccess, handlerChecks("code_review:configure", "code_review:auto_approve")),
	)
	.add(
		// Vendor-neutral: resolves a commit by SHA across all connected providers.
		// `:sha` is a raw string (NOT `GitCommitSha`) on purpose — unguarded telemetry
		// values must reach the handler so they surface as VcsCommitShaInvalidError
		// (422) rather than a generic decode 400.
		HttpApiEndpoint.get("vcsCommitDetail", "/vcs/commits/:sha", {
			params: {
				sha: Schema.String.check(Schema.isMinLength(1)),
			},
			success: VcsCommitDetailResponse,
			error: [
				VcsCommitShaInvalidError,
				VcsCommitNotFoundError,
				IntegrationsNotConnectedError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		// Bulk sibling of vcsCommitDetail, for list views that would otherwise
		// issue one request (and one CORS preflight) per row. `shas` is a raw
		// comma-separated string for the same reason `:sha` is raw above —
		// unguarded telemetry values must reach the handler, which drops the
		// ones it can't resolve instead of failing the whole batch.
		HttpApiEndpoint.get("vcsCommitDetails", "/vcs/commits", {
			query: Schema.Struct({
				shas: Schema.String.check(Schema.isMinLength(1)),
			}),
			success: VcsCommitDetailsResponse,
			error: [IntegrationsNotConnectedError, IntegrationsUpstreamError, IntegrationsPersistenceError],
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		// `ranges` is `base..head` pairs, comma-separated, answered in request order.
		// Raw strings like `shas` above: an unresolvable end reads `unavailable`.
		HttpApiEndpoint.get("vcsCommitRanges", "/vcs/commit-ranges", {
			query: Schema.Struct({
				ranges: Schema.String.check(Schema.isMinLength(1)),
				limit: Schema.optional(
					Schema.FiniteFromString.check(
						Schema.isBetween({ minimum: 0, maximum: VCS_COMMIT_RANGE_COMMITS_MAX }),
					),
				),
			}),
			success: VcsCommitRangesResponse,
			error: [IntegrationsPersistenceError],
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		// Scoped to one repository the org has connected, so the picker's options can
		// never come from a repo this tenant cannot see. `limit` is bounded because
		// the provider call behind it fetches a single page — this lists the PRs
		// somebody might be about to attach, not a repository's history.
		HttpApiEndpoint.get("vcsPullRequests", "/vcs/pull-requests", {
			query: Schema.Struct({
				repository: Schema.String.check(Schema.isMinLength(1)),
				limit: Schema.optional(
					Schema.FiniteFromString.check(
						Schema.isBetween({ minimum: 1, maximum: VCS_PULL_REQUESTS_MAX_LIMIT }),
					),
				),
			}),
			success: VcsPullRequestsResponse,
			error: [
				IntegrationsNotConnectedError,
				IntegrationsValidationError,
				IntegrationsUpstreamError,
				IntegrationsPersistenceError,
			],
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.prefix("/internal/integrations")
	.middleware(SessionAuthorization)
	.annotate(EndpointAccess, handlerChecks("integrations:manage")) {}
