// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
/**
 * Cloudflare edge-analytics collector.
 *
 * Polls the Cloudflare GraphQL Analytics API for every org with a connected Cloudflare account
 * and writes the results into the regular OTel metrics pipeline (`metrics_sum`/`metrics_gauge`
 * Tinybird datasources), so the metric explorer, dashboard builder, and alerting all work on
 * edge data with zero new query paths.
 *
 * Collected datasets are described by the {@link DATASETS} registry — one generic poll pipeline
 * drives them all:
 * - `http_requests` (zone-scoped `httpRequestsAdaptiveGroups`): request counts by cache status ×
 *   response-status class, bytes, visits, and zone-level TTFB / origin-duration percentiles per
 *   5-min bucket.
 * - `workers_invocations` (account-scoped `workersInvocationsAdaptive`): Worker requests/errors
 *   and CPU-time/duration percentiles per script.
 *
 * State lives in `cloudflare_analytics_state` (one row per org × account × dataset × zone —
 * orgs connect multiple Cloudflare accounts, each polled as its own unit with its own lease,
 * call budget and discovery): watermark of the last fully-ingested bucket, cached dataset
 * `settings` (Cloudflare's per-plan limits), a lease column as the tick-overlap guard, and
 * last success/error for the integration UI. The
 * poll loop is resumable by construction — a budget-exhausted backfill simply continues from
 * its watermark on the next tick. Metrics delivery is at-least-once: a window is only ever
 * ingested before its watermark advances and windows never overlap, so steady state writes each
 * row once — but a crash between the gateway accepting a batch and the frontier write landing
 * replays that window next tick (the warehouse has no dedupe key to absorb it).
 */
import { cloudflareDatasetUnavailable } from "@maple/domain/cloudflare-analytics"
import { randomUUID } from "node:crypto"
import {
	CloudflareAnalyticsWorkersStatus,
	CloudflareAnalyticsZoneStatus,
	CloudflareConnectedAccountStatus,
	CloudflareFeatureSwitches,
	type CloudflareFeatureSettingsRequest,
	CloudflareIntegrationStatus,
	CloudflareServiceUsage,
	CloudflareUsageBucket,
	CloudflareUsageResponse,
	IntegrationsNotConnectedError,
	IntegrationsPersistenceError,
	IntegrationsRevokedError,
	IntegrationsUpstreamError,
	IntegrationsValidationError,
	OrgId,
	UserId as UserIdSchema,
} from "@maple/domain/http"
import * as CH from "@maple/query-engine/ch"
import * as PG from "@maple-dev/effect-orm/postgres"
import { leaseClaimable, leaseStillOurs } from "./lease"
import {
	CloudflareAnalyticsState,
	CloudflareFeatureSettings,
	CloudflareHyperdriveConfigs,
	CloudflareZoneSettings,
	OAuthConnections,
	type CloudflareAnalyticsStateRow as StoredStateRow,
	type CloudflareHyperdriveConfigRow,
} from "@maple/db/tables"
import {
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Match,
	Metric,
	Option,
	Predicate,
	Ref,
	Result,
	Schema,
	String as Str,
	Record as Rec,
} from "effect"
import * as CloudflareAnalyticsMetrics from "@maple/backend/observability/CloudflareAnalyticsMetrics"
import {
	graphqlQuery,
	listHyperdriveConfigs as listAccountHyperdriveConfigs,
	listWorkerScripts,
	listZones,
	type CloudflareGraphqlError,
	type CloudflareHyperdriveConfig,
	type CloudflareZone,
} from "@maple/backend/services/integrations/CloudflareApi"
import type { SourceId, UserId } from "@maple/primitives"
import { pollStatus } from "./integration-inventory"
import type { SourceResourceCount } from "@maple/domain/source-health"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import { Env } from "@maple/backend/platform/Env"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { CloudflareOAuthService } from "@maple/backend/services/auth/CloudflareOAuthService"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { OrgIngestKeysService } from "@maple/backend/services/org/OrgIngestKeysService"
import { isRefusal, makeIngestSender } from "@maple/backend/services/ingest/ingest-sender"
import {
	isSourcePaused,
	type PollOutcome as SourcePollOutcome,
	reportPoll,
	stampedSourceId,
} from "@maple/backend/services/integrations/integration-sources"
import {
	mapDnsGroups,
	mapDurableObjectsGroups,
	mapFirewallGroups,
	mapHttpDimensionGroups,
	mapHttpGroups,
	mapHttpPathGroups,
	mapQueueBacklogGroups,
	mapQueueConsumersGroups,
	mapWorkersGroups,
	type CloudflareMetricRows,
} from "./cloudflare-analytics/mapping"
import { metricRowsToOtlp } from "./cloudflare-analytics/otlp"
import {
	accountAnalyticsDocument,
	DatasetSettings,
	decodeAccountAnalyticsEnvelope,
	decodeDnsZoneNode,
	decodeDurableObjectsAccountNode,
	decodeFirewallZoneNode,
	decodeHttpDimensionsZoneNode,
	decodeHttpPathsZoneNode,
	decodeHttpZoneNode,
	decodeQueueBacklogAccountNode,
	decodeQueueConsumersAccountNode,
	decodeSettingsResponse,
	decodeWorkersAccountNode,
	decodeZoneAnalyticsEnvelope,
	decodeZoneTagOption,
	DNS_DATASET,
	dnsSelection,
	DO_DATASET,
	durableObjectsSelection,
	FIREWALL_DATASET,
	firewallSelection,
	HTTP_DATASET,
	HTTP_DIMENSIONS_DATASET,
	HTTP_PATHS_DATASET,
	httpDimensionsSelection,
	httpPathsSelection,
	httpSelection,
	MAX_ZONES_PER_QUERY,
	QUEUE_BACKLOG_DATASET,
	QUEUE_CONSUMERS_DATASET,
	queueBacklogSelection,
	queueConsumersSelection,
	settingsQuery,
	toGraphqlTime,
	WORKERS_DATASET,
	workersSelection,
	zoneAnalyticsDocument,
	zoneChunkSizeFor,
	type DatasetSettingsContract,
	type SettingsResponseContract,
} from "./cloudflare-analytics/queries"
import { ALL_CLOUDFLARE_FEATURES, anyFeatureOn, disabledDatasets } from "./cloudflare-analytics/features"
import * as Integrations from "@maple/query-engine-integrations"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { pollFleet } from "./poll-fleet"
import { parseWarehouseDateTime } from "@maple/query-engine"
import type { MapleDbError } from "@maple/db/client"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"

const featureSwitchesOf = (row: PG.SelectRowOf<typeof CloudflareFeatureSettings>) =>
	new CloudflareFeatureSwitches({
		httpTrafficEnabled: row.httpTrafficEnabled,
		firewallEnabled: row.firewallEnabled,
		dnsEnabled: row.dnsEnabled,
		workersEnabled: row.workersEnabled,
		queuesEnabled: row.queuesEnabled,
		durableObjectsEnabled: row.durableObjectsEnabled,
	})

/** The poller mirrors its writes onto the rows it loaded, so it holds them mutable. */
type CloudflareAnalyticsStateRow = { -readonly [K in keyof StoredStateRow]: StoredStateRow[K] }
type StateRowSet = PG.UpdateSetOf<typeof CloudflareAnalyticsState>

/**
 * OAuth scopes the poller needs (space-delimited ids in `oauth_connections.scope`). Kept next to
 * the service so the HTTP status route and the poll gating share one source of truth.
 *   - account-analytics.read → account-scoped datasets (workersInvocationsAdaptive)
 *   - analytics.read         → zone-scoped datasets (httpRequestsAdaptiveGroups) — WITHOUT this the
 *                              zone GraphQL query is rejected "not authorized" even though zones list
 *   - zone.read              → zone discovery (REST /zones); grants config read, NOT analytics
 * A connection missing any of these is treated as not analytics-capable so the UI prompts a
 * reconnect (existing tokens predating a scope addition won't carry it). Ids verified verbatim
 * against the live registry (GET /client/v4/oauth/scopes).
 */
const CLOUDFLARE_ANALYTICS_SCOPES = ["account-analytics.read", "analytics.read", "zone.read"] as const

export const hasAnalyticsScopes = (scope: string): boolean => {
	const granted = new Set(Arr.filter(Str.split(/[\s,]+/)(scope), (s) => s.length > 0))
	return Arr.every(CLOUDFLARE_ANALYTICS_SCOPES, (required) => granted.has(required))
}

const BUCKET_MS = 5 * 60_000
/** Never query buckets younger than this — ABR data needs a few minutes to become complete. */
const SAFETY_LAG_MS = 10 * 60_000
/**
 * A caught-up row waits until this much is pending before its next head poll. Cloudflare's
 * limiter charges per zone x dataset, not per time span, so a 15-min window costs the same as a
 * 5-min one: polling every third tick cuts steady-state spend 3x.
 */
const MIN_HEAD_WINDOW_MS = 15 * 60_000
/** How far back the first poll reaches (further bounded by the plan's `notOlderThan`). */
const BACKFILL_MS = 24 * 60 * 60_000
/** How far a backlogged head may lag before its oldest buckets are skipped (see `headFloor`). */
const HEAD_MAX_LAG_MS = 3 * 24 * 60 * 60_000
/**
 * Max window per GraphQL call. 12 buckets × worst-case ~200 (cacheStatus × status) groups stays
 * comfortably under Cloudflare's 5000-rows-per-selection cap.
 */
const MAX_WINDOW_MS = 60 * 60_000
/**
 * Adaptive per-GRANT call cap per tick (additive increase, multiplicative decrease). Cloudflare
 * meters GraphQL per holder (300 queries per 5 min by default) and returns no remaining-budget
 * signal, while other traffic on the customer's login shares that limit. So a fixed cap is either
 * far below the real limit (slow backfill) or above what's left (rate-limited every tick). The
 * cap is shared across a grant's accounts (`planAccountBudgets`) and persisted on the org's
 * workers anchor rows: a rate-limited tick halves it, a tick that spent it grows it by a step.
 */
const GRANT_CAP_INITIAL = 60
const GRANT_CAP_FLOOR = 5
/** Half the default 300/5min holder limit, so our own polling never takes all of it. */
const GRANT_CAP_CEILING = 150
const GRANT_CAP_STEP = 5
const LEASE_MS = 4 * 60_000
/**
 * How long a connection sits out after any rate-limited poll. Held as the tick lease (see
 * `releaseLease`), which stays under the `2 * LEASE_MS` corrupt-lease escape hatch.
 */
const RATE_LIMIT_BACKOFF_MS = 5 * 60_000
/**
 * Escalating backoff steps for ingest refusing the org's metrics (402 billing, 401/403 key
 * refused), persisted on the anchor row (`backoffUntil`) so they outlast the lease escape hatch.
 * Clears on the first accepted ingest. Rate limits never escalate: they take the lease hold.
 */
const INGEST_REFUSED_BACKOFF_STEPS_MS = [7 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const
const SETTINGS_TTL_MS = 24 * 60 * 60_000
/** Zone discovery (REST pagination) runs hourly; poll ticks in between reuse the state rows. */
const DISCOVERY_TTL_MS = 60 * 60_000

const MISSING_SCOPES_ERROR =
	"Cloudflare connection lacks the analytics scopes — reconnect the integration to update permissions"

/** A dataset with no good poll in this long reads stale, the same window as the inventory. */
const DATASET_STALE_MS = 30 * 60_000

const GRANT_REVOKED_REASON = "The Cloudflare grant was revoked. Reconnect Cloudflare."

const floorToBucket = (ms: number) => ms - (ms % BUCKET_MS)

const decodeUserIdSync = Schema.decodeUnknownSync(UserIdSchema)
const decodeOrgId = Schema.decodeUnknownSync(OrgId)
const encodeJsonSync = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** Synthetic actor stamped on rows the poller writes on the org's behalf (ingest keys, state). */
const SYSTEM_USER_ID = decodeUserIdSync("system-cloudflare-analytics")

const toPersistenceError = makePersistenceErrorMapper(
	IntegrationsPersistenceError,
	"Cloudflare analytics database error",
)

/** Integrations-page usage window: last 24h in hourly buckets. */
const USAGE_WINDOW_MS = 24 * 60 * 60_000
const USAGE_BUCKET_SECONDS = 3600
const WORKER_SERVICE_PREFIX = "cloudflare-worker/"
const QUEUE_SERVICE_PREFIX = "cloudflare-queue/"
const ZONE_SERVICE_PREFIX = "cloudflare/"

/** Epoch ms → warehouse DateTime64 literal (`YYYY-MM-DD HH:MM:SS.mmm`, UTC). */
const toWarehouseDateTime64 = (ms: number) => {
	const d = new Date(ms)
	const pad = (n: number, w = 2) => Str.padStart(w, "0")(n.toString())
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`
}

interface PollWindow {
	readonly start: number
	readonly end: number
}

/** Context for mapping one zone/account node's decoded groups to metric rows. */
interface DatasetMapTarget {
	readonly orgId: OrgId
	readonly accountId: string
	/** The state row the node belongs to (zone datasets: that zone's row; account: the anchor row). */
	readonly row: CloudflareAnalyticsStateRow
	/** Live Worker script names (REST enumeration); null when unavailable → no filtering. */
	readonly liveScripts: ReadonlySet<string> | null
}

interface DatasetDef {
	readonly id: string
	readonly scope: "zone" | "account"
	/** Lowercased needles identifying this dataset's quantile fields in GraphQL error text. */
	readonly quantileNeedles: ReadonlyArray<string>
	/** Needle for the settings `availableFields` probe (see {@link quantilesFromAvailableFields}). */
	readonly availableFieldsNeedle: string
	/**
	 * Aliases this dataset's selections use inside the shared `zones`/`accounts` node. Used to
	 * attribute a GraphQL error `path` back to the owning dataset in a batched document.
	 */
	readonly aliases: ReadonlyArray<string>
	/** Selection fragment(s) rendered inside the shared zone/account node of a batched document. */
	readonly selection: (options: { readonly withQuantiles: boolean }) => string
	/** Decode this dataset's aliases out of one zone/account node and map them to metric rows. */
	readonly mapNode: (
		node: unknown,
		target: DatasetMapTarget,
	) => Effect.Effect<CloudflareMetricRows, IntegrationsPersistenceError>
	/**
	 * Extract this dataset's settings node from a decoded settings response; `undefined` → the
	 * response carried nothing for this row (its cached settings stay untouched).
	 */
	readonly settingsNode: (
		decoded: SettingsResponseContract,
		row: CloudflareAnalyticsStateRow,
	) => DatasetSettingsContract | null | undefined
}

const decodeError = (dataset: string) =>
	new IntegrationsPersistenceError({
		message: `Cloudflare GraphQL ${dataset} analytics response had an unexpected shape`,
	})

/**
 * Zone HTTP settings are the same node for every `httpRequestsAdaptiveGroups`-backed dataset, so
 * the path/dimension datasets ride the existing `settingsQuery` unchanged.
 */
const httpZoneSettingsNode = (
	decoded: SettingsResponseContract,
	row: CloudflareAnalyticsStateRow,
): DatasetSettingsContract | null | undefined => {
	return Option.match(
		Arr.findFirst(decoded.viewer.zones ?? [], (entry) => entry.zoneTag === row.zoneId),
		{ onNone: () => undefined, onSome: (zone) => zone.settings?.httpRequestsAdaptiveGroups ?? null },
	)
}

const httpDataset: DatasetDef = {
	id: HTTP_DATASET,
	scope: "zone",
	quantileNeedles: ["edgetimetofirstbytems", "quantiles"],
	availableFieldsNeedle: "edgetimetofirstbytems",
	aliases: ["groups", "latency"],
	selection: httpSelection,
	mapNode: (node, target) =>
		decodeHttpZoneNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("HTTP"),
				onSuccess: (decoded) =>
					mapHttpGroups({
						orgId: target.orgId,
						zoneId: target.row.zoneId,
						zoneName: target.row.zoneName ?? target.row.zoneId,
						groups: decoded.groups ?? [],
						latency: decoded.latency ?? [],
					}),
			}),
		),
	settingsNode: httpZoneSettingsNode,
}

/**
 * Paths get their own DatasetDef rather than two more aliases on {@link httpDataset} because
 * `partForError` attributes GraphQL errors to a dataset *by alias*: a plan that gates
 * `clientRequestPath` would otherwise disable requests, bytes, visits and latency along with it.
 * Its own entry costs one state row per zone and isolates that failure.
 *
 * The empty `availableFieldsNeedle` keeps `quantilesAvailable` true, so this dataset batches into
 * the same zone document as `http_requests` — zero extra GraphQL calls in steady state.
 */
const httpPathsDataset: DatasetDef = {
	id: HTTP_PATHS_DATASET,
	scope: "zone",
	quantileNeedles: [],
	availableFieldsNeedle: "",
	aliases: ["paths", "pathErrors"],
	selection: httpPathsSelection,
	mapNode: (node, target) =>
		decodeHttpPathsZoneNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("HTTP paths"),
				onSuccess: (decoded) =>
					mapHttpPathGroups({
						orgId: target.orgId,
						zoneId: target.row.zoneId,
						zoneName: target.row.zoneName ?? target.row.zoneId,
						groups: decoded.paths ?? [],
						errors: decoded.pathErrors ?? [],
					}),
			}),
		),
	settingsNode: httpZoneSettingsNode,
}

/** Country + client (method/protocol/device) breakdowns; same isolation argument as paths. */
const httpDimensionsDataset: DatasetDef = {
	id: HTTP_DIMENSIONS_DATASET,
	scope: "zone",
	quantileNeedles: [],
	availableFieldsNeedle: "",
	aliases: ["countryAgg", "clientAgg"],
	selection: httpDimensionsSelection,
	mapNode: (node, target) =>
		decodeHttpDimensionsZoneNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("HTTP dimensions"),
				onSuccess: (decoded) =>
					mapHttpDimensionGroups({
						orgId: target.orgId,
						zoneId: target.row.zoneId,
						zoneName: target.row.zoneName ?? target.row.zoneId,
						countries: decoded.countryAgg ?? [],
						clients: decoded.clientAgg ?? [],
					}),
			}),
		),
	settingsNode: httpZoneSettingsNode,
}

const workersDataset: DatasetDef = {
	id: WORKERS_DATASET,
	scope: "account",
	quantileNeedles: ["cputime", "quantiles"],
	availableFieldsNeedle: "cputime",
	aliases: ["invocations"],
	selection: workersSelection,
	mapNode: (node, target) =>
		decodeWorkersAccountNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("workers"),
				onSuccess: (decoded) =>
					mapWorkersGroups({
						orgId: target.orgId,
						accountId: target.accountId,
						groups: decoded.invocations ?? [],
						liveScripts: target.liveScripts,
					}),
			}),
		),
	settingsNode: (decoded) => decoded.viewer.accounts?.[0]?.settings?.workersInvocationsAdaptive ?? null,
}

const firewallDataset: DatasetDef = {
	id: FIREWALL_DATASET,
	scope: "zone",
	quantileNeedles: [],
	// No quantile fields exist on this dataset; the empty needle keeps `quantilesAvailable` true
	// so its rows batch into the same document group as the HTTP rows.
	availableFieldsNeedle: "",
	aliases: ["firewall"],
	selection: firewallSelection,
	mapNode: (node, target) =>
		decodeFirewallZoneNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("firewall"),
				onSuccess: (decoded) =>
					mapFirewallGroups({
						orgId: target.orgId,
						zoneId: target.row.zoneId,
						zoneName: target.row.zoneName ?? target.row.zoneId,
						groups: decoded.firewall ?? [],
					}),
			}),
		),
	settingsNode: (decoded, row) => {
		return Option.match(
			Arr.findFirst(decoded.viewer.zones ?? [], (entry) => entry.zoneTag === row.zoneId),
			{
				onNone: () => undefined,
				onSome: (zone) => zone.settings?.firewallEventsAdaptiveGroups ?? null,
			},
		)
	},
}

const dnsDataset: DatasetDef = {
	id: DNS_DATASET,
	scope: "zone",
	quantileNeedles: [],
	availableFieldsNeedle: "",
	aliases: ["dns"],
	selection: dnsSelection,
	mapNode: (node, target) =>
		decodeDnsZoneNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("DNS"),
				onSuccess: (decoded) =>
					mapDnsGroups({
						orgId: target.orgId,
						zoneId: target.row.zoneId,
						zoneName: target.row.zoneName ?? target.row.zoneId,
						groups: decoded.dns ?? [],
					}),
			}),
		),
	settingsNode: (decoded, row) => {
		return Option.match(
			Arr.findFirst(decoded.viewer.zones ?? [], (entry) => entry.zoneTag === row.zoneId),
			{ onNone: () => undefined, onSome: (zone) => zone.settings?.dnsAnalyticsAdaptiveGroups ?? null },
		)
	},
}

const queueBacklogDataset: DatasetDef = {
	id: QUEUE_BACKLOG_DATASET,
	scope: "account",
	quantileNeedles: [],
	availableFieldsNeedle: "",
	aliases: ["queueBacklog"],
	selection: queueBacklogSelection,
	mapNode: (node, target) =>
		decodeQueueBacklogAccountNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("queue backlog"),
				onSuccess: (decoded) =>
					mapQueueBacklogGroups({
						orgId: target.orgId,
						accountId: target.accountId,
						groups: decoded.queueBacklog ?? [],
					}),
			}),
		),
	settingsNode: (decoded) => decoded.viewer.accounts?.[0]?.settings?.queueBacklogAdaptiveGroups ?? null,
}

const queueConsumersDataset: DatasetDef = {
	id: QUEUE_CONSUMERS_DATASET,
	scope: "account",
	quantileNeedles: [],
	availableFieldsNeedle: "",
	aliases: ["queueConsumers"],
	selection: queueConsumersSelection,
	mapNode: (node, target) =>
		decodeQueueConsumersAccountNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("queue consumers"),
				onSuccess: (decoded) =>
					mapQueueConsumersGroups({
						orgId: target.orgId,
						accountId: target.accountId,
						groups: decoded.queueConsumers ?? [],
					}),
			}),
		),
	settingsNode: (decoded) =>
		decoded.viewer.accounts?.[0]?.settings?.queueConsumerMetricsAdaptiveGroups ?? null,
}

const durableObjectsDataset: DatasetDef = {
	id: DO_DATASET,
	scope: "account",
	quantileNeedles: ["walltime"],
	availableFieldsNeedle: "walltime",
	aliases: ["durableObjects"],
	selection: durableObjectsSelection,
	mapNode: (node, target) =>
		decodeDurableObjectsAccountNode(node).pipe(
			Effect.mapBoth({
				onFailure: () => decodeError("durable objects"),
				onSuccess: (decoded) =>
					mapDurableObjectsGroups({
						orgId: target.orgId,
						accountId: target.accountId,
						groups: decoded.durableObjects ?? [],
						liveScripts: target.liveScripts,
					}),
			}),
		),
	settingsNode: (decoded) =>
		decoded.viewer.accounts?.[0]?.settings?.durableObjectsInvocationsAdaptiveGroups ?? null,
}

const DATASETS: ReadonlyArray<DatasetDef> = [
	httpDataset,
	httpPathsDataset,
	httpDimensionsDataset,
	firewallDataset,
	dnsDataset,
	workersDataset,
	queueBacklogDataset,
	queueConsumersDataset,
	durableObjectsDataset,
]
const DATASET_BY_ID = new Map(Arr.map(DATASETS, (dataset) => [dataset.id, dataset]))
const ZONE_DATASETS = Arr.filter(DATASETS, (dataset) => dataset.scope === "zone")
const ACCOUNT_DATASETS = Arr.filter(DATASETS, (dataset) => dataset.scope === "account")

/** Classify GraphQL-level errors (HTTP 200 + errors[]) into the poller's reaction. */
type GraphqlErrorKind = "authz" | "disabled" | "quantiles-unavailable" | "rate-limited" | "other"

const graphqlErrorCode = (error: CloudflareGraphqlError): string | null => {
	const extensions = error.extensions
	if (typeof extensions === "object" && extensions !== null && "code" in extensions) {
		const code = extensions.code
		if (typeof code === "string") return code
	}
	return null
}

// Cloudflare gates analytics datasets/fields by plan tier. A query for a dataset (or field) the
// zone's plan doesn't include comes back as an "access controls" / "does not have access to the
// path|field" GraphQL error (sometimes also tagged extensions.code:"authz"). These are expected
// per-plan degradations, not incidents — they must route to the quiet `disabled` /
// `quantiles-unavailable` paths rather than raising `AnalyticsPollError`.
const isPlanGatedMessage = (message: string): boolean => {
	const lower = Str.toLowerCase(message)
	return (
		Str.includes("does not have access to the path")(lower) ||
		Str.includes("does not have access to the field")(lower) ||
		Str.includes("access controls")(lower)
	)
}

/**
 * Cloudflare enforces ~300 GraphQL queries / 5 min per account and reports exhaustion as an
 * HTTP 200 + `errors[]` payload ("Rate limiter budget depleted. Please try again after 5
 * minutes."), so the SDK-level Retry/Retry-After handling never sees it. It is a property of the
 * ACCOUNT and of our own tick pacing — not of a dataset, a zone, or a tenant — so it must never
 * become a per-dataset failure event.
 */
const isRateLimitedMessage = (message: string): boolean => {
	const lower = Str.toLowerCase(message)
	return (
		Str.includes("rate limiter budget depleted")(lower) ||
		Str.includes("rate limit")(lower) ||
		Str.includes("limit exceeded")(lower) ||
		Str.includes("too many requests")(lower)
	)
}

const isRateLimitedCode = (code: string | null): boolean =>
	code != null && /rate[_-]?limit|too[_-]?many[_-]?requests/i.test(code)

const classifyGraphqlErrors = (
	errors: ReadonlyArray<CloudflareGraphqlError>,
	quantileNeedles: ReadonlyArray<string>,
): GraphqlErrorKind => {
	// Checked first: a depleted budget voids the whole document, so any other classification of the
	// same payload would be an artifact of which selection Cloudflare happened to name.
	if (
		Arr.some(
			errors,
			(error) => isRateLimitedMessage(error.message) || isRateLimitedCode(graphqlErrorCode(error)),
		)
	) {
		return "rate-limited"
	}
	const messages = Arr.map(errors, (error) => Str.toLowerCase(error.message))
	// Plan lacks the dataset's timing-quantile fields → the query referenced an "unknown"/"cannot
	// query" field, or Cloudflare reports the plan "does not have access to the field". Degrade to
	// counters-only instead of erroring forever.
	if (
		Arr.some(
			messages,
			(message) =>
				(Str.includes("unknown")(message) ||
					Str.includes("cannot query")(message) ||
					Str.includes("does not have access to the field")(message)) &&
				Arr.some(quantileNeedles, (needle) => Str.includes(needle)(message)),
		)
	) {
		return "quantiles-unavailable"
	}
	// Plan lacks the whole dataset/path → an "access controls" / "does not have access to the path"
	// error. Expected per-plan gating: quietly disable the dataset (stops polling until a settings
	// change / reconnect re-enables it) rather than raising. Checked BEFORE the authz-code branch
	// because Cloudflare tags some plan-gating errors with extensions.code:"authz".
	if (Arr.some(messages, isPlanGatedMessage)) {
		return "disabled"
	}
	// extensions.code carries Cloudflare's machine-readable classification ("authz" on permission
	// failures); the message substrings are only a fallback for errors that omit it.
	if (Arr.some(errors, (error) => graphqlErrorCode(error) === "authz")) return "authz"
	if (
		Arr.some(
			messages,
			(message) =>
				Str.includes("not authorized")(message) ||
				Str.includes("unauthorized")(message) ||
				Str.includes("access denied")(message),
		)
	) {
		return "authz"
	}
	if (
		Arr.some(
			messages,
			(message) => Str.includes("not enabled")(message) || Str.includes("disabled")(message),
		)
	) {
		return "disabled"
	}
	return "other"
}

const graphqlErrorMessage = (errors: ReadonlyArray<CloudflareGraphqlError>): string =>
	Str.slice(
		0,
		500,
	)(
		Arr.join(
			Arr.map(errors, (e) => e.message),
			"; ",
		),
	)

interface ParsedSettings {
	readonly notOlderThanMs: number | null
	readonly maxDurationMs: number | null
}

const decodeStoredSettings = Schema.decodeUnknownOption(Schema.fromJsonString(DatasetSettings))

const decodeLiveScripts = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/** Cached live-script enumeration from the workers anchor row; null → unavailable → no filtering. */
const parseLiveScripts = (liveScriptsJson: string | null): ReadonlySet<string> | null =>
	liveScriptsJson == null
		? null
		: Option.match(decodeLiveScripts(liveScriptsJson), {
				onNone: () => null,
				onSome: (scripts) => new Set(scripts),
			})

const parseStoredSettings = (settingsJson: string | null): ParsedSettings => {
	if (!settingsJson) return { notOlderThanMs: null, maxDurationMs: null }
	return Option.match(decodeStoredSettings(settingsJson), {
		onNone: () => ({ notOlderThanMs: null, maxDurationMs: null }),
		onSome: (parsed) => ({
			notOlderThanMs: typeof parsed.notOlderThan === "number" ? parsed.notOlderThan * 1000 : null,
			maxDurationMs: typeof parsed.maxDuration === "number" ? parsed.maxDuration * 1000 : null,
		}),
	})
}

/** `availableFields` naming isn't pinned by docs — match on substring, defaulting to available. */
const quantilesFromAvailableFields = (
	settings: DatasetSettingsContract | null | undefined,
	needle: string,
): boolean => {
	const fields = settings?.availableFields
	if (fields == null) return true
	return Arr.some(fields, (field) => Str.includes(needle)(Str.toLowerCase(field)))
}

/** Per-query window cap: never exceed {@link MAX_WINDOW_MS}, and honor the plan's `maxDuration`. */
const maxWindowMs = (row: CloudflareAnalyticsStateRow): number => {
	const settings = parseStoredSettings(row.settingsJson)
	return Math.min(MAX_WINDOW_MS, settings.maxDurationMs ?? MAX_WINDOW_MS)
}

/** Oldest bucket the backfill may reach: the 24h floor, further bounded by the plan's `notOlderThan`. */
const backfillFloor = (row: CloudflareAnalyticsStateRow, now: number): number => {
	const settings = parseStoredSettings(row.settingsJson)
	const retentionFloor =
		settings.notOlderThanMs != null ? floorToBucket(now - settings.notOlderThanMs) + BUCKET_MS : null
	const start = floorToBucket(now - SAFETY_LAG_MS - BACKFILL_MS)
	return retentionFloor != null ? Math.max(start, retentionFloor) : start
}

/**
 * Oldest bucket a lagging head may read. With a known plan retention it reaches back to that
 * retention (at most {@link HEAD_MAX_LAG_MS}), so a backlog past the 24h backfill floor keeps
 * draining instead of skipping unread buckets. Unknown retention keeps the backfill floor.
 */
const headFloor = (row: CloudflareAnalyticsStateRow, now: number): number => {
	const { notOlderThanMs } = parseStoredSettings(row.settingsJson)
	if (notOlderThanMs == null) return backfillFloor(row, now)
	return Math.max(
		floorToBucket(now - SAFETY_LAG_MS - HEAD_MAX_LAG_MS),
		floorToBucket(now - notOlderThanMs) + BUCKET_MS,
	)
}

/**
 * HEAD window — the newest un-ingested slice, fetched FIRST every tick so a freshly-connected
 * integration surfaces near-live data within one tick. The first poll (null watermark) grabs just
 * the newest window; steady state is the `[watermark, horizon]` delta once it reaches
 * {@link MIN_HEAD_WINDOW_MS}. Null until then.
 *
 * A backlogged window ends on a multiple of the window size, so zones whose watermarks drifted
 * apart (one chunk rate-limited, its siblings not) share windows again and batch into full documents.
 */
const headWindow = (row: CloudflareAnalyticsStateRow, now: number): PollWindow | null => {
	const effectiveEnd = floorToBucket(now - SAFETY_LAG_MS)
	const window = maxWindowMs(row)
	const start = floorToBucket(Math.max(row.watermarkAt ?? effectiveEnd - window, headFloor(row, now)))
	const fullEnd = start + window
	if (fullEnd >= effectiveEnd) {
		return effectiveEnd - start < Math.min(MIN_HEAD_WINDOW_MS, window)
			? null
			: { start, end: effectiveEnd }
	}
	const grid = floorToBucket(window)
	return { start, end: grid < BUCKET_MS ? fullEnd : fullEnd - (fullEnd % grid) }
}

/**
 * BACKFILL window — the next older history slice, walking DOWN from the backfill frontier toward
 * {@link backfillFloor}. Null until the first head poll seeds `backfillAt`, and once history is
 * complete. Planned after the head pass so it only consumes leftover call budget.
 */
const backfillWindow = (row: CloudflareAnalyticsStateRow, now: number): PollWindow | null => {
	if (row.backfillAt == null) return null
	const floor = backfillFloor(row, now)
	const end = floorToBucket(row.backfillAt)
	if (end <= floor) return null
	const start = Math.max(floorToBucket(end - maxWindowMs(row)), floor)
	if (end <= start) return null
	return { start, end }
}

/** One dataset's slice of a batched GraphQL document. */
interface WorkPart {
	readonly dataset: DatasetDef
	readonly rows: CloudflareAnalyticsStateRow[]
}

interface WorkItem {
	readonly scope: "zone" | "account"
	/** Datasets sharing this document, in registry order (stable document shape). */
	readonly parts: ReadonlyArray<WorkPart>
	readonly window: PollWindow
	readonly withQuantiles: boolean
	/** Which frontier this window advances — head items are planned (and thus polled) before backfill. */
	readonly phase: "head" | "backfill"
}

/**
 * Plan one poll round. The HEAD pass (newest windows) is emitted before the BACKFILL pass so the
 * caller spends its per-tick call budget on live data first and history second. Head items run
 * oldest window first, so a dataset or zone the budget cut short last tick (its watermark now the
 * oldest) leads the next one instead of losing to the same zone documents forever. Within each pass,
 * all rows sharing an identical (window, quantile-flag) — the steady state — merge into ONE
 * GraphQL document per scope, with each dataset contributing aliased selections: GROUP_LIMIT is
 * per selection, so batching datasets costs nothing on the row cap and keeps the steady-state
 * call count at one zone document per 10-zone chunk plus one account document. A newly-added
 * dataset backfills through its own (differing-window) documents until it converges. Zone-scoped
 * documents are capped at Cloudflare's 10-zones-per-query limit.
 */
const buildWorkItems = (rows: ReadonlyArray<CloudflareAnalyticsStateRow>, now: number): WorkItem[] => {
	const planPass = (
		phase: WorkItem["phase"],
		selectWindow: (row: CloudflareAnalyticsStateRow, now: number) => PollWindow | null,
	): WorkItem[] => {
		const items: WorkItem[] = []
		for (const scope of ["zone", "account"] as const) {
			const groups = new Map<
				string,
				{
					byDataset: Map<string, CloudflareAnalyticsStateRow[]>
					window: PollWindow
					withQuantiles: boolean
				}
			>()
			for (const row of rows) {
				const dataset = DATASET_BY_ID.get(row.dataset)
				if (!dataset || dataset.scope !== scope || !row.enabled) continue
				const window = selectWindow(row, now)
				if (window == null) continue
				const key = `${window.start}:${window.end}:${row.quantilesAvailable}`
				let group = groups.get(key)
				if (!group) {
					group = { byDataset: new Map(), window, withQuantiles: row.quantilesAvailable }
					groups.set(key, group)
				}
				const list = group.byDataset.get(dataset.id)
				if (list) list.push(row)
				else group.byDataset.set(dataset.id, [row])
			}
			const scopeDatasets = scope === "zone" ? ZONE_DATASETS : ACCOUNT_DATASETS
			for (const group of groups.values()) {
				if (scope === "account") {
					const parts = Arr.flatMap(scopeDatasets, (dataset) => {
						const datasetRows = group.byDataset.get(dataset.id)
						return datasetRows ? [{ dataset, rows: datasetRows }] : []
					})
					if (parts.length > 0) {
						items.push({
							scope,
							parts,
							window: group.window,
							withQuantiles: group.withQuantiles,
							phase,
						})
					}
					continue
				}
				const zoneIds = [
					...new Set(Arr.map([...group.byDataset.values()].flat(), (row) => row.zoneId)),
				].sort()
				// Every dataset in this group contributes its own node to the shared `zones`
				// selection, and Cloudflare rejects the document on `zones × nodes`, not on zones
				// alone — so the chunk has to shrink as datasets batch together.
				const nodeCount = Arr.filter(scopeDatasets, (dataset) =>
					group.byDataset.has(dataset.id),
				).length
				for (const chunk of Arr.chunksOf(zoneIds, zoneChunkSizeFor(nodeCount))) {
					const chunkSet = new Set(chunk)
					const parts = Arr.flatMap(scopeDatasets, (dataset) => {
						const datasetRows = Arr.filter(group.byDataset.get(dataset.id) ?? [], (row) =>
							chunkSet.has(row.zoneId),
						)
						return datasetRows.length > 0 ? [{ dataset, rows: datasetRows }] : []
					})
					if (parts.length > 0) {
						items.push({
							scope,
							parts,
							window: group.window,
							withQuantiles: group.withQuantiles,
							phase,
						})
					}
				}
			}
		}
		return items
	}
	// Stable sort: equal windows keep the zone-then-account registry order.
	const head = [...planPass("head", headWindow)].sort((a, b) => a.window.start - b.window.start)
	return [...head, ...planPass("backfill", backfillWindow)]
}

/** One account's slice of the grant's tick: the cumulative call count it may spend up to. */
interface AccountBudget {
	readonly accountId: string
	readonly callLimit: number
}

/**
 * Split the grant's per-tick call budget across its accounts, which poll sequentially. Accounts
 * go oldest head watermark first, and each one reserves a fair share (capped at its pending head
 * work, zero when it has none) that the accounts before it may not spend. Without the reservation the first account in
 * status order spent the whole budget and the others got no calls for days. Unreserved calls
 * still go to whoever needs them, so a busy account keeps its throughput when its siblings are idle.
 */
const planAccountBudgets = (
	accountIds: ReadonlyArray<string>,
	rows: ReadonlyArray<CloudflareAnalyticsStateRow>,
	now: number,
	grantCap: number,
	zoneSettings: ReadonlyMap<string, ZoneWatchSettings>,
): Array<AccountBudget> => {
	// Zero once accounts outnumber the budget: then the oldest-first order alone rotates them.
	const fairShare = Math.floor(grantCap / Math.max(1, accountIds.length))
	const planned = Arr.map(accountIds, (accountId) => {
		const accountRows = Arr.filter(rows, (row) => row.accountId === accountId)
		const head = Arr.filter(buildWorkItems(accountRows, now), (item) => item.phase === "head")
		// A caught-up account reserves nothing, so its idle share stays with the busy siblings.
		// First discovery or a stale settings probe still needs a call even without head work.
		const needsCall =
			accountRows.length === 0 ||
			head.length > 0 ||
			Arr.some(accountRows, (row) =>
				needsSettingsProbe(row, zoneSettings.get(accountId) ?? WATCH_ALL_ZONES, now),
			)
		return {
			accountId,
			oldest: Arr.reduce(head, Infinity, (min, item) => Math.min(min, item.window.start)),
			reserve: needsCall ? Math.min(fairShare, Math.max(1, head.length)) : 0,
		}
	}).sort((a, b) => (a.oldest === b.oldest ? 0 : a.oldest < b.oldest ? -1 : 1))
	return Arr.map(planned, ({ accountId }, index) => ({
		accountId,
		callLimit:
			grantCap - Arr.reduce(planned.slice(index + 1), 0, (sum, account) => sum + account.reserve),
	}))
}

const clampGrantCap = (cap: number) => Math.min(GRANT_CAP_CEILING, Math.max(GRANT_CAP_FLOOR, cap))

/** The org's current cap: the lowest one stored on its workers anchor rows, else the start value. */
const grantCapOf = (rows: ReadonlyArray<CloudflareAnalyticsStateRow>): number => {
	const stored = Arr.flatMap(rows, (row) =>
		row.dataset === WORKERS_DATASET && row.zoneId === "" && row.grantCallCap !== null
			? [row.grantCallCap]
			: [],
	)
	return clampGrantCap(stored.length === 0 ? GRANT_CAP_INITIAL : Math.min(...stored))
}

/**
 * The cap for the next tick. Only a tick that spent its whole cap grows it: a caught-up org
 * never tested the higher cap, and growing it anyway would let the next backlog jump to the
 * ceiling in one burst.
 */
const nextGrantCap = (cap: number, tick: { readonly rateLimited: boolean; readonly callsMade: number }) =>
	clampGrantCap(tick.rateLimited ? Math.floor(cap / 2) : tick.callsMade >= cap ? cap + GRANT_CAP_STEP : cap)

/** A connection's persisted poll backoff, as stored on its workers anchor row. */
type ConnectionBackoff = Pick<StoredStateRow, "backoffUntil" | "backoffStreak" | "backoffReason">

const CLEARED_BACKOFF: ConnectionBackoff = { backoffUntil: null, backoffStreak: 0, backoffReason: null }

const isBackedOff = (backoff: ConnectionBackoff, now: number) =>
	backoff.backoffUntil !== null && backoff.backoffUntil > now

/** The next ingest_refused step: a repeat climbs the ladder (capped at its top), another reason starts over. */
const escalateIngestRefusedBackoff = (previous: ConnectionBackoff, end: number): ConnectionBackoff => {
	const steps = INGEST_REFUSED_BACKOFF_STEPS_MS
	const streak = Math.min(
		(previous.backoffReason === "ingest_refused" ? previous.backoffStreak : 0) + 1,
		steps.length,
	)
	const step = steps[streak - 1] ?? steps[0]
	return { backoffUntil: end + step, backoffStreak: streak, backoffReason: "ingest_refused" }
}

/** What one poll did to the connection's backoff. Null leaves the stored state untouched. */
const backoffAfterPoll = (
	previous: ConnectionBackoff,
	poll: {
		readonly deliveryBlocked: boolean
		readonly rateLimited: boolean
		readonly answeredCalls: number
		readonly rowsIngested: number
	},
	end: number,
): ConnectionBackoff | null => {
	if (poll.deliveryBlocked) return escalateIngestRefusedBackoff(previous, end)
	// `rate_limited` rows are no longer written but may still be stored; an answered call clears them.
	const recovered =
		previous.backoffReason === "ingest_refused"
			? poll.rowsIngested > 0
			: previous.backoffReason === "rate_limited" && poll.answeredCalls > 0
	return recovered ? CLEARED_BACKOFF : null
}

/** Take one call from the grant's shared tick budget; false once `callLimit` is spent. */
const takeCall = (budget: Ref.Ref<number>, callLimit: number) =>
	Ref.modify(budget, (calls) => (calls >= callLimit ? [false, calls] : [true, calls + 1]))

/**
 * Attribute a GraphQL error to the document part that owns it. Execution errors carry a `path`
 * whose string segments include the failing selection's alias; validation errors (e.g. a plan
 * lacking a quantile field rejects the whole document) carry no path, so fall back to matching
 * the dataset's quantile needles against the message. Null → unattributable, applies to every part.
 */
const partForError = (error: CloudflareGraphqlError, parts: ReadonlyArray<WorkPart>): WorkPart | null => {
	if (Arr.isArray(error.path)) {
		for (const segment of error.path) {
			if (typeof segment !== "string") continue
			const part = Arr.findFirst(parts, (candidate) => candidate.dataset.aliases.includes(segment))
			if (Option.isSome(part)) return part.value
		}
	}
	const message = Str.toLowerCase(error.message)
	return Option.getOrNull(
		Arr.findFirst(parts, (candidate) =>
			Arr.some(candidate.dataset.quantileNeedles, (needle) => Str.includes(needle)(message)),
		),
	)
}

/**
 * A genuine poll failure — as opposed to an expected per-plan degradation. Carries everything the
 * single observation seam needs to (a) record health onto `cloudflare_analytics_state` and (b) emit
 * an observable signal. A failure therefore CANNOT be constructed without the context needed to see
 * it, which is the whole point: the old context-free `{ kind: "failed" }` sentinel let every failure
 * path silently drop its own message into a DB column with zero telemetry.
 */
interface DatasetPollFailure {
	readonly scope: "zone" | "account"
	readonly datasetId: string
	readonly kind: "authz" | "upstream" | "revoked" | "billing" | "other"
	readonly message: string
	/** State rows this failure applies to (used for the health write when not org-wide). */
	readonly rowIds: ReadonlyArray<string>
	/** revoked → record on ALL of the org's rows instead of just `rowIds`. */
	readonly orgWide?: boolean
	/** Also flip `enabled = false` (revoked / hard-disabled datasets). */
	readonly disable?: boolean
}

/**
 * Internal-only tagged error — never returned over HTTP. Failing with it inside the
 * `datasetPollFailed` span records an OTel exception event, so a broken integration surfaces in
 * `find_errors` / the errors page through the SAME pipeline as every other error, instead of being
 * buried in `cloudflare_analytics_state.lastError` where nothing watches it.
 */
class CloudflareAnalyticsPollError extends Schema.TaggedError<CloudflareAnalyticsPollError>()(
	"@maple/backend/integrations/CloudflareAnalyticsPollError",
	{
		message: Schema.String,
		orgId: OrgId,
		dataset: Schema.String,
		kind: Schema.Literals(["authz", "upstream", "revoked", "billing", "other"]),
	},
) {}

type PollOutcome =
	| { readonly kind: "advanced"; readonly ingested: number }
	| { readonly kind: "quantiles-downgraded" }
	| { readonly kind: "disabled" }
	| { readonly kind: "rate-limited"; readonly message: string }
	| { readonly kind: "plan-blocked"; readonly message: string }
	| { readonly kind: "failed"; readonly failure: DatasetPollFailure }
	/** A sibling's error nulled the document's data; this part did not fail and is re-queried alone. */
	| { readonly kind: "voided" }

/** Failures the tenant (permissions, plan) or Cloudflare (5xx, timeouts) owns; only `other` may be ours. */
const isTenantOrVendorFailure = (kind: DatasetPollFailure["kind"]) => kind !== "other"

/** Typed constructor so each failure site returns `PollOutcome` (widens the failure off `as const`). */
const failedOutcome = (failure: DatasetPollFailure): PollOutcome => ({ kind: "failed", failure })

/** One dataset's outcome from a batched document poll. */
interface PartResult {
	readonly part: WorkPart
	readonly outcome: PollOutcome
}

/** Every part of a document fails the same way (transport-level errors: revoked/upstream). */
const allPartsFailed = (
	item: WorkItem,
	kind: DatasetPollFailure["kind"],
	message: string,
	options?: { readonly orgWide?: boolean; readonly disable?: boolean },
): Array<PartResult> =>
	Arr.map(item.parts, (part) => ({
		part,
		outcome: failedOutcome({
			scope: part.dataset.scope,
			datasetId: part.dataset.id,
			kind,
			message,
			rowIds: Arr.map(part.rows, (row) => row.id),
			...options,
		}),
	}))

/**
 * One quiet outcome for the whole document, rather than one per part. A
 * depleted GraphQL budget voids every selection at once, so fanning it out per dataset × zone-chunk
 * turned one self-inflicted pacing problem into ~1,700 `CloudflareAnalyticsPollError` events a day.
 * It is expected degradation (like `quantiles-unavailable`), not an incident: the caller logs a
 * warning, marks the org's tick, and backs off.
 */
const documentRateLimited = (item: WorkItem, message: string): Array<PartResult> => {
	const part = item.parts[0]
	if (part === undefined) return []
	return [{ part, outcome: { kind: "rate-limited", message } }]
}

/** What one chunk polled, so a stalled dataset or zone is one span query away. */
const chunkSpanAttributes = (item: WorkItem, accountId: string, now: number) => {
	const rows = Arr.flatMap(item.parts, (part) => part.rows)
	const zoneNames = Arr.dedupe(
		Arr.flatMap(rows, (row) => (row.zoneName === null ? [] : [row.zoneName])),
	).sort()
	return {
		"maple.cloudflare.account_id": accountId,
		"maple.cloudflare.scope": item.scope,
		"maple.cloudflare.phase": item.phase,
		"maple.cloudflare.datasets": Arr.join(
			Arr.map(item.parts, (part) => part.dataset.id),
			",",
		),
		"maple.cloudflare.zone_count":
			item.scope === "zone" ? Arr.dedupe(Arr.map(rows, (row) => row.zoneId)).length : 0,
		"maple.cloudflare.zones": Arr.join(zoneNames, ","),
		"maple.cloudflare.window.start": toGraphqlTime(item.window.start),
		"maple.cloudflare.window.end": toGraphqlTime(item.window.end),
		"maple.cloudflare.window.lag_ms": now - item.window.end,
	}
}

/** A chunk's result for its span: the distinct outcome kinds and the rows it shipped. */
const chunkOutcomeAttributes = (results: ReadonlyArray<PartResult>) => ({
	"maple.cloudflare.outcome": Arr.join(Arr.dedupe(Arr.map(results, ({ outcome }) => outcome.kind)), ","),
	"maple.cloudflare.rows_ingested": Arr.reduce(results, 0, (sum, { outcome }) =>
		outcome.kind === "advanced" ? sum + outcome.ingested : sum,
	),
})

interface DatasetLag {
	readonly dataset: string
	readonly zoneName: string | null
	readonly lagMs: number
}

/** Worst watermark lag per dataset across enabled, already-polled rows. */
const datasetLags = (rows: ReadonlyArray<CloudflareAnalyticsStateRow>, now: number): Array<DatasetLag> => {
	const worst = new Map<string, DatasetLag>()
	for (const row of rows) {
		if (!row.enabled || row.watermarkAt === null || !DATASET_BY_ID.has(row.dataset)) continue
		const lag = { dataset: row.dataset, zoneName: row.zoneName, lagMs: now - row.watermarkAt }
		const current = worst.get(row.dataset)
		if (current === undefined || lag.lagMs > current.lagMs) worst.set(row.dataset, lag)
	}
	return [...worst.values()]
}

type PollStopReason =
	| "revoked"
	| "ingest_refused"
	| "rate_limited"
	| "caught_up"
	| "budget_exhausted"
	| "no_progress"

/**
 * Ingest refusing the org's metrics (402: no plan or limit reached; 401/403: key refused). A
 * state the tenant or Maple fixes, not a poll failure: one quiet outcome, recorded on the connection's
 * health, never an exception event. Each tick used to raise one, which is ~1.5k errors a day.
 */
const documentPlanBlocked = (item: WorkItem, message: string): Array<PartResult> => {
	const part = item.parts[0]
	if (part === undefined) return []
	return [{ part, outcome: { kind: "plan-blocked", message } }]
}

/** An ingest refusal (401/402/403): returned, not failed, so the emit span is not an error. */
interface IngestRefused {
	readonly refused: string
}

/**
 * The single seam that turns a poll failure into signal: health is on the rows and the summary;
 * only an `other` failure (possibly ours) adds an OTel exception event + ERROR log, the tenant's or
 * Cloudflare's own failures log a warning on an Ok span. This
 * is the ONLY place that reacts to a `DatasetPollFailure`; every failure path just classifies and
 * returns one, so a new failure path is observable by construction rather than by remembering to
 * instrument it. Expected degradations (`quantiles-downgraded`, `disabled`) never reach here.
 */
const observeDatasetFailure = (orgId: OrgId, failure: DatasetPollFailure) =>
	Effect.gen(function* () {
		const fields = {
			orgId,
			dataset: failure.datasetId,
			scope: failure.scope,
			kind: failure.kind,
			affectedRows: failure.rowIds.length,
			error: failure.message,
		}
		// The tenant's grant or Cloudflare's outage, already on the rows and the source's health:
		// a warning, not an exception event every tick (one org's token raised ~1.2k a day).
		if (isTenantOrVendorFailure(failure.kind)) {
			return yield* Effect.logWarning("cloudflare-analytics dataset poll refused", fields)
		}
		yield* Effect.logError("cloudflare-analytics dataset poll failed", fields)
		// Failing inside the span below is what records the exception event that error_events /
		// find_errors unwrap. Caught immediately after the span boundary so a single bad dataset
		// never fails the org poll.
		return yield* new CloudflareAnalyticsPollError({
			message: failure.message,
			orgId,
			dataset: failure.datasetId,
			kind: failure.kind,
		})
	}).pipe(
		Effect.withSpan("CloudflareAnalyticsService.datasetPollFailed", {
			attributes: {
				orgId,
				"maple.cloudflare.dataset": failure.datasetId,
				"maple.cloudflare.error.kind": failure.kind,
				"maple.cloudflare.error": failure.message,
			},
		}),
		// Swallow after the span boundary so one bad dataset never fails the org poll — the span
		// has already recorded the exception event by the time we get here.
		Effect.ignore,
	)

/** The customer's zone choice for one account. An account without a stored row watches everything. */
interface ZoneWatchSettings {
	readonly watchNewZones: boolean
	readonly zoneOverrides: Readonly<Record<string, boolean>>
}

const WATCH_ALL_ZONES: ZoneWatchSettings = { watchNewZones: true, zoneOverrides: {} }

const isZoneWatched = (settings: ZoneWatchSettings, zoneId: string): boolean =>
	settings.zoneOverrides[zoneId] ?? settings.watchNewZones

/**
 * A row whose cached settings are older than the TTL and that the settings refresh will query:
 * enabled, or denied by its cached settings (so the daily refresh can see it come back), and for a
 * zone dataset only while the customer still watches the zone.
 */
const needsSettingsProbe = (
	row: CloudflareAnalyticsStateRow,
	watch: ZoneWatchSettings,
	now: number,
): boolean =>
	(row.enabled || cloudflareDatasetUnavailable(row.settingsJson)) &&
	(DATASET_BY_ID.get(row.dataset)?.scope !== "zone" || isZoneWatched(watch, row.zoneId)) &&
	(row.settingsFetchedAt == null || now - row.settingsFetchedAt > SETTINGS_TTL_MS)

interface ZoneSettingsUpdate {
	readonly accountId: string
	readonly watchNewZones: boolean
	readonly zones: ReadonlyArray<{ readonly zoneId: string; readonly watched: boolean }>
}

interface CloudflareAnalyticsZoneStatusFields {
	readonly id: string
	readonly name: string
	readonly enabled: boolean
	readonly watched: boolean
	readonly lastSyncedAt: number | null
	readonly lastError: string | null
	readonly watermarkAt: number | null
	readonly backfillAt: number | null
}

interface CloudflareAnalyticsWorkersStatusFields {
	readonly enabled: boolean
	readonly lastSyncedAt: number | null
	readonly lastError: string | null
	readonly watermarkAt: number | null
	readonly backfillAt: number | null
}

/** One connected account's collection state. */
interface CloudflareAnalyticsAccountStatus {
	readonly accountId: string
	readonly zones: ReadonlyArray<CloudflareAnalyticsZoneStatusFields>
	readonly workers: CloudflareAnalyticsWorkersStatusFields | null
	readonly watchNewZones: boolean
}

interface CloudflareAnalyticsStatus {
	/** Per-account breakdown, ordered by accountId for stability. */
	readonly accounts: ReadonlyArray<CloudflareAnalyticsAccountStatus>
	/** All accounts' zones merged — the pre-multi-account org-wide view. */
	readonly zones: ReadonlyArray<CloudflareAnalyticsZoneStatusFields>
	/** Merged workers state across accounts (first account's when several exist). */
	readonly workers: CloudflareAnalyticsWorkersStatusFields | null
}

interface PollOrgSummary {
	readonly orgId: OrgId
	readonly skipped: string | null
	readonly callsMade: number
	readonly rowsIngested: number
	readonly failures: ReadonlyArray<DatasetPollFailure>
}

interface PollAllOrgsSummary {
	readonly orgs: number
	readonly rowsIngested: number
	readonly failures: number
	readonly skipped: number
	readonly perOrg: ReadonlyArray<{
		readonly orgId: OrgId
		readonly skipped: string | null
		readonly callsMade: number
		readonly rowsIngested: number
		readonly failures: number
	}>
}

export interface CloudflareAnalyticsServiceApi {
	readonly pollAllOrgs: Effect.Effect<PollAllOrgsSummary, IntegrationsPersistenceError>
	readonly pollOrg: (orgId: OrgId) => Effect.Effect<PollOrgSummary, IntegrationsPersistenceError>
	readonly getStatus: (
		orgId: OrgId,
	) => Effect.Effect<CloudflareAnalyticsStatus, IntegrationsPersistenceError>
	readonly getIntegrationStatus: (
		orgId: OrgId,
	) => Effect.Effect<CloudflareIntegrationStatus, IntegrationsPersistenceError>
	readonly getUsage: (orgId: OrgId) => Effect.Effect<CloudflareUsageResponse, IntegrationsPersistenceError>
	/** Non-deleted Hyperdrive config inventory rows, refreshed by the hourly discovery pass. */
	readonly listHyperdriveConfigs: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyArray<CloudflareHyperdriveConfigRow>, IntegrationsPersistenceError>
	/**
	 * Recovery hook for reconnect — see the implementation below for why this exists.
	 * Scoped to one account when `accountId` is given (the reconnect callback knows it).
	 */
	readonly resetOrgState: (
		orgId: OrgId,
		accountId?: string,
	) => Effect.Effect<void, IntegrationsPersistenceError>
	/** Replace one account's zone selection; paused zones stop polling on the next tick. */
	readonly setZoneSettings: (
		orgId: OrgId,
		userId: UserId,
		update: ZoneSettingsUpdate,
	) => Effect.Effect<void, IntegrationsValidationError | IntegrationsPersistenceError>
	/** Turn features on or off; a switched-off feature is skipped from the next poll on. */
	readonly setFeatures: (
		orgId: OrgId,
		userId: UserId,
		update: CloudflareFeatureSettingsRequest,
	) => Effect.Effect<
		CloudflareFeatureSwitches,
		IntegrationsNotConnectedError | IntegrationsPersistenceError
	>
	/** The enabled HTTP-dataset zone row by name, naming the account that owns it; null when unknown. */
	readonly findHttpZone: (
		orgId: OrgId,
		zoneName: string,
	) => Effect.Effect<
		{ readonly zoneId: string; readonly accountId: string } | null,
		IntegrationsPersistenceError
	>
}

export class CloudflareAnalyticsService extends Context.Service<
	CloudflareAnalyticsService,
	CloudflareAnalyticsServiceApi
>()("@maple/backend/services/CloudflareAnalyticsService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const env = yield* Env
		const warehouse = yield* WarehouseQueryService
		const oauth = yield* CloudflareOAuthService
		const ingestKeys = yield* OrgIngestKeysService
		const orgClickHouse = yield* OrgClickHouseSettingsService

		const apiBaseUrl = env.MAPLE_CLOUDFLARE_API_BASE_URL
		/** The ingest gateway's OTLP metrics endpoint — poller metrics flow through it like all telemetry. */
		const ingest = yield* makeIngestSender

		const dbExecute = makeDbExecute(database, "CloudflareAnalyticsService", toPersistenceError)

		const loadStateRows = (orgId: OrgId, accountId?: string) =>
			dbExecute((db): Effect.Effect<ReadonlyArray<CloudflareAnalyticsStateRow>, MapleDbError> =>
				db.run(
					PG.from(CloudflareAnalyticsState)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							accountId === undefined ? undefined : $.accountId.eq(accountId),
						]),
				),
			).pipe(Effect.map((rows) => Arr.copy(rows)))

		/** The org's stored zone choices by account; accounts missing from the map watch every zone. */
		const loadZoneSettings = (orgId: OrgId, accountId?: string) =>
			dbExecute((db) =>
				db.run(
					PG.from(CloudflareZoneSettings)
						.select("accountId", "watchNewZones", "zoneOverrides")
						.where(($) => [
							$.orgId.eq(orgId),
							accountId === undefined ? undefined : $.accountId.eq(accountId),
						]),
				),
			).pipe(
				Effect.map(
					(rows) =>
						new Map(
							Arr.map(rows, (row): [string, ZoneWatchSettings] => [
								row.accountId,
								{ watchNewZones: row.watchNewZones, zoneOverrides: row.zoneOverrides },
							]),
						),
				),
			)

		/** The org's feature switches; every feature is on until someone changes one. */
		const loadFeatures = (orgId: OrgId) =>
			dbExecute((db) =>
				db.run(
					PG.from(CloudflareFeatureSettings)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				),
			).pipe(
				Effect.map((rows) => {
					const row = rows[0]
					return row === undefined ? ALL_CLOUDFLARE_FEATURES : featureSwitchesOf(row)
				}),
			)

		/** One IN-list UPDATE over the given state rows; no-op on an empty id list. */
		const updateRows = (rowIds: ReadonlyArray<string>, set: StateRowSet) => {
			const [first, ...rest] = rowIds
			return first === undefined
				? Effect.void
				: dbExecute((db) =>
						db.run(
							PG.update(CloudflareAnalyticsState)
								.set(set)
								.where(($) => [$.id.in_(first, ...rest)]),
						),
					)
		}

		const recordError = (
			rowIds: ReadonlyArray<string>,
			message: string,
			now: number,
			options?: { disable?: boolean },
		) =>
			updateRows(rowIds, {
				lastError: Str.slice(0, 500)(message),
				lastErrorAt: now,
				...(options?.disable ? { enabled: false } : undefined),
				updatedAt: now,
			})

		/** Stamp an error on every state row of one connection (org × account). */
		const recordConnectionError = (
			orgId: OrgId,
			accountId: string,
			message: string,
			now: number,
			options?: { disable?: boolean },
		) =>
			dbExecute((db) =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({
							lastError: Str.slice(0, 500)(message),
							lastErrorAt: now,
							...(options?.disable ? { enabled: false } : undefined),
							updatedAt: now,
						})
						.where(($) => [$.orgId.eq(orgId), $.accountId.eq(accountId)]),
				),
			)

		/**
		 * Advance the HEAD frontier after a live window landed, and seed the backfill frontier on the
		 * first head poll. The `isNull(backfillAt)` guard means a batched re-seed never rewinds
		 * in-progress history for rows that are already backfilling.
		 */
		const advanceHead = (
			rowIds: ReadonlyArray<string>,
			headEndMs: number,
			headStartMs: number,
			now: number,
		) =>
			updateRows(rowIds, {
				watermarkAt: headEndMs,
				lastSuccessAt: now,
				lastError: null,
				lastErrorAt: null,
				updatedAt: now,
			}).pipe(
				Effect.andThen(
					rowIds.length === 0
						? Effect.void
						: dbExecute((db) =>
								db.run(
									PG.update(CloudflareAnalyticsState)
										.set({ backfillAt: headStartMs, updatedAt: now })
										.where(($) => [PG.inList($.id, rowIds), $.backfillAt.isNull()]),
								),
							),
				),
			)

		/** Advance the BACKFILL frontier down after an older history window landed. */
		const advanceBackfill = (rowIds: ReadonlyArray<string>, backfillStartMs: number, now: number) =>
			updateRows(rowIds, {
				backfillAt: backfillStartMs,
				lastSuccessAt: now,
				lastError: null,
				lastErrorAt: null,
				updatedAt: now,
			})

		/**
		 * Ensure one state row per account-scoped dataset exists (zoneId = ""). The workers row
		 * stays the org's lease anchor and gives scope errors somewhere to land even before zone
		 * discovery has ever succeeded; sibling account datasets ride along here.
		 */
		const ensureAccountRows = (orgId: OrgId, accountId: string, now: number) =>
			dbExecute((db) =>
				db.run(
					PG.insertInto(CloudflareAnalyticsState)
						.values(
							Arr.map(ACCOUNT_DATASETS, (dataset) => ({
								id: randomUUID(),
								orgId,
								accountId,
								dataset: dataset.id,
								zoneId: "",
								createdAt: now,
								updatedAt: now,
							})),
						)
						.onConflictDoNothing(),
				),
			)

		/** Persist the org's adaptive call cap on every one of its workers anchor rows. */
		const storeGrantCap = (orgId: OrgId, cap: number) =>
			dbExecute((db) =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({ grantCallCap: cap })
						.where(($) => [$.orgId.eq(orgId), $.dataset.eq(WORKERS_DATASET), $.zoneId.eq("")]),
				),
			)

		/**
		 * Claim the connection's tick lease via its workers anchor row. Returns the claimed anchor
		 * (it carries the zone-discovery timestamp) or null: no anchor yet, another tick owns it,
		 * or a backoff written after this tick planned is still running.
		 */
		const claimLease = (orgId: OrgId, accountId: string, now: number) =>
			dbExecute((db): Effect.Effect<ReadonlyArray<CloudflareAnalyticsStateRow>, MapleDbError> =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({ leaseUntil: now + LEASE_MS, updatedAt: now })
						.where(($) => [
							$.orgId.eq(orgId),
							$.accountId.eq(accountId),
							$.dataset.eq(WORKERS_DATASET),
							$.zoneId.eq(""),
							// A live lease never exceeds now + LEASE_MS; one past 2x is corrupt and reclaimed.
							leaseClaimable($.leaseUntil, now, 2 * LEASE_MS),
							PG.or($.backoffUntil.isNull(), $.backoffUntil.lte(now)),
						])
						.returning(),
				),
			).pipe(Effect.map((rows) => rows[0] ?? null))

		/**
		 * Release the tick lease. `holdUntilMs` keeps it held instead of clearing it, which is how a
		 * rate-limited org sits out the next tick(s) — `claimLease` already refuses a live lease, and
		 * a hold under `2 * LEASE_MS` stays inside its corrupt-lease escape hatch.
		 *
		 * Compare-and-set on `claimedUntil` (the value this tick's claim wrote): a tick that
		 * outlived its own lease must not clear the successor's — releasing the successor's live
		 * lease would let a third tick overlap it and replay the same windows into the gateway.
		 * `backoff` rides the same CAS, so a tick that lost its lease (or was reset) writes nothing.
		 */
		const releaseLease = (
			orgId: OrgId,
			accountId: string,
			now: number,
			claimedUntil: number | null,
			holdUntilMs?: number,
			backoff?: ConnectionBackoff,
		) =>
			dbExecute((db) =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({ ...backoff, leaseUntil: holdUntilMs ?? null, updatedAt: now })
						.where(($) => [
							$.orgId.eq(orgId),
							$.accountId.eq(accountId),
							$.dataset.eq(WORKERS_DATASET),
							$.zoneId.eq(""),
							leaseStillOurs($.leaseUntil, claimedUntil),
						]),
				),
			)

		/**
		 * Reconcile discovered zones against http_requests state rows and stamp the discovery time
		 * on the anchor row. Returns the org's resulting row set so the caller skips a re-SELECT.
		 */
		const reconcileZones = Effect.fn("CloudflareAnalyticsService.reconcileZones")(function* (
			orgId: OrgId,
			accountId: string,
			zones: ReadonlyArray<CloudflareZone>,
			anchorId: string,
			now: number,
			zonesTruncated: boolean,
		) {
			const rows = yield* loadStateRows(orgId, accountId)
			const settings = (yield* loadZoneSettings(orgId, accountId)).get(accountId) ?? WATCH_ALL_ZONES
			yield* Effect.annotateCurrentSpan(
				"maple.cloudflare.zones_unwatched",
				Arr.filter(zones, (zone) => !isZoneWatched(settings, zone.id)).length,
			)
			// Every zone-scoped dataset gets one state row per discovered zone — reconcile them all.
			const byDatasetZone = new Map<string, CloudflareAnalyticsStateRow>()
			for (const row of rows) {
				if (DATASET_BY_ID.get(row.dataset)?.scope === "zone") {
					byDatasetZone.set(`${row.dataset}:${row.zoneId}`, row)
				}
			}

			const missing = Arr.flatMap(ZONE_DATASETS, (dataset) =>
				Arr.map(
					Arr.filter(zones, (zone) => !byDatasetZone.has(`${dataset.id}:${zone.id}`)),
					(zone) => ({
						id: randomUUID(),
						orgId,
						accountId,
						dataset: dataset.id,
						zoneId: zone.id,
						zoneName: zone.name,
						enabled: isZoneWatched(settings, zone.id),
						createdAt: now,
						updatedAt: now,
					}),
				),
			)
			const inserted =
				missing.length === 0
					? []
					: yield* dbExecute(
							(db): Effect.Effect<ReadonlyArray<CloudflareAnalyticsStateRow>, MapleDbError> =>
								db.run(
									PG.insertInto(CloudflareAnalyticsState)
										.values(missing)
										.onConflictDoNothing()
										.returning(),
								),
						)

			// Pause every unwatched row, listed or not: this repairs a reconnect's blanket re-enable
			// even when the zone fell past a truncated listing.
			const paused = Arr.filter(
				rows,
				(row) =>
					DATASET_BY_ID.get(row.dataset)?.scope === "zone" &&
					row.enabled &&
					!isZoneWatched(settings, row.zoneId),
			)
			yield* updateRows(
				Arr.map(paused, (row) => row.id),
				{ enabled: false, updatedAt: now },
			)
			for (const row of paused) row.enabled = false

			const drifted = Arr.flatMap(ZONE_DATASETS, (dataset) =>
				Arr.flatMap(zones, (zone) => {
					const existing = byDatasetZone.get(`${dataset.id}:${zone.id}`)
					const watched =
						isZoneWatched(settings, zone.id) &&
						!cloudflareDatasetUnavailable(existing?.settingsJson)
					if (!existing || (existing.zoneName === zone.name && existing.enabled === watched))
						return []
					return [{ existing, zone, watched }]
				}),
			)
			yield* Effect.forEach(
				drifted,
				({ existing, zone, watched }) =>
					// Respect cached capability; the daily settings refresh owns recovery.
					Effect.andThen(
						updateRows([existing.id], { zoneName: zone.name, enabled: watched, updatedAt: now }),
						Effect.sync(() => {
							existing.zoneName = zone.name
							existing.enabled = watched
						}),
					),
				{ discard: true },
			)

			// `rows` is already scoped to this connection's account, so a zone that moved to a
			// sibling account is disabled here and freshly discovered by that account's tick.
			// Never off a truncated listing: a zone past the discovery cap was unseen, not
			// removed, and disabling it would silently stop its telemetry.
			const seen = new Set(Arr.map(zones, (zone) => zone.id))
			const vanished = zonesTruncated
				? []
				: Arr.filter(
						rows,
						// Already-vanished rows (off, settings cleared) are written once, not every discovery.
						(row) =>
							DATASET_BY_ID.get(row.dataset)?.scope === "zone" &&
							!seen.has(row.zoneId) &&
							(row.enabled || row.settingsJson !== null),
					)
			yield* updateRows(
				Arr.map(vanished, (row) => row.id),
				{
					enabled: false,
					settingsJson: null,
					settingsFetchedAt: null,
					lastError: "Zone no longer present on the Cloudflare account",
					lastErrorAt: now,
					updatedAt: now,
				},
			)
			for (const row of vanished) {
				row.enabled = false
				row.settingsJson = null
				row.settingsFetchedAt = null
			}

			yield* updateRows([anchorId], { discoveredAt: now, updatedAt: now })

			return [...rows, ...inserted]
		})

		/**
		 * Refresh stale per-plan dataset settings. Returns true when anything was written — the
		 * caller then reloads its row set (and skips the reload otherwise).
		 */
		const refreshSettings = Effect.fn("CloudflareAnalyticsService.refreshSettings")(function* (
			accessToken: string,
			accountId: string,
			rows: ReadonlyArray<CloudflareAnalyticsStateRow>,
			now: number,
			budget: Ref.Ref<number>,
			callLimit: number,
		) {
			const first = rows[0]
			if (first === undefined) return false
			const watch = (yield* loadZoneSettings(first.orgId, accountId)).get(accountId) ?? WATCH_ALL_ZONES
			const stale = Arr.filter(rows, (row) => needsSettingsProbe(row, watch, now))
			if (stale.length === 0) return false

			const staleZone = Arr.filter(stale, (row) => DATASET_BY_ID.get(row.dataset)?.scope === "zone")
			const staleAccount = Arr.filter(
				stale,
				(row) => DATASET_BY_ID.get(row.dataset)?.scope === "account",
			)
			// Multiple zone datasets share a zone's settings node — chunk by DISTINCT zoneId so a
			// zone with several stale dataset rows costs one settings slot, not one per dataset.
			const staleZoneIds = [...new Set(Arr.map(staleZone, (row) => row.zoneId))].sort()
			const zoneIdChunks = Arr.chunksOf(staleZoneIds, MAX_ZONES_PER_QUERY)

			// The account settings ride along with the first zone chunk; with no zones we still
			// need one account-only call for the account-scoped rows.
			const plans: Array<{
				zones: ReadonlyArray<CloudflareAnalyticsStateRow>
				zoneIds: ReadonlyArray<string>
				includeAccount: boolean
			}> =
				zoneIdChunks.length > 0
					? Arr.map(zoneIdChunks, (zoneIds, index) => {
							const idSet = new Set(zoneIds)
							return {
								zones: Arr.filter(staleZone, (row) => idSet.has(row.zoneId)),
								zoneIds,
								includeAccount: index === 0 && staleAccount.length > 0,
							}
						})
					: staleAccount.length > 0
						? [{ zones: [], zoneIds: [], includeAccount: true }]
						: []

			// `stopped` ends the pass: the call budget ran out or the token was revoked.
			const outcome = yield* Effect.reduce(
				plans,
				() => ({ wrote: false, stopped: false }),
				(state, plan) =>
					state.stopped
						? Effect.succeed(state)
						: Effect.gen(function* () {
								if (!(yield* takeCall(budget, callLimit))) return { ...state, stopped: true }
								const result = yield* graphqlQuery(
									accessToken,
									{
										query: settingsQuery({ withZones: plan.zoneIds.length > 0 }),
										variables: {
											accountTag: accountId,
											...(plan.zoneIds.length > 0
												? { zoneTags: plan.zoneIds }
												: undefined),
										},
									},
									apiBaseUrl,
								).pipe(
									// Token died mid-refresh: stop burning settings calls — every further one
									// would 401 too. The poll loop records the revoke on its first chunk.
									Effect.catchTags({
										"@maple/http/errors/IntegrationsRevokedError": (error) =>
											Effect.logWarning("cloudflare-analytics settings query failed", {
												errorTag: error._tag,
												error: error.message,
											}).pipe(Effect.as("revoked" as const)),
										"@maple/http/errors/IntegrationsUpstreamError": (error) =>
											Effect.logWarning("cloudflare-analytics settings query failed", {
												errorTag: error._tag,
												error: error.message,
											}).pipe(Effect.as(null)),
									}),
								)
								if (result === "revoked") return { ...state, stopped: true }
								if (result == null || result.errors.length > 0) return state

								const decoded = yield* decodeSettingsResponse(result.data).pipe(
									Effect.catch((error) =>
										Effect.logWarning(
											"cloudflare-analytics settings response decode failed",
											{
												error: String(error),
											},
										).pipe(Effect.as(null)),
									),
								)
								if (decoded == null) return state

								// Group rows by their resulting update payload — zones on the same Cloudflare
								// plan (the common case) collapse into one UPDATE.
								const updates = new Map<string, { ids: string[]; set: StateRowSet }>()
								for (const row of [
									...plan.zones,
									...(plan.includeAccount ? staleAccount : []),
								]) {
									const dataset = DATASET_BY_ID.get(row.dataset)
									if (!dataset) continue
									const settings = dataset.settingsNode(decoded, row)
									if (settings === undefined) continue
									// A denied row stays denied until Cloudflare answers definitively: a missing node or an
									// `enabled: null` answer keeps the cached denial, but the probe is still stamped so the row
									// waits a full TTL instead of spending a settings call every tick.
									const answered = settings == null ? null : encodeJsonSync(settings)
									const keepsDenial =
										cloudflareDatasetUnavailable(row.settingsJson) &&
										settings?.enabled !== true &&
										!cloudflareDatasetUnavailable(answered)
									const settingsJson = keepsDenial ? row.settingsJson : answered
									const quantilesAvailable = quantilesFromAvailableFields(
										settings,
										dataset.availableFieldsNeedle,
									)
									const disabled = cloudflareDatasetUnavailable(settingsJson)
									const recovered =
										!disabled &&
										settings?.enabled === true &&
										cloudflareDatasetUnavailable(row.settingsJson)
									const set: StateRowSet = {
										settingsJson,
										settingsFetchedAt: now,
										quantilesAvailable,
										...(disabled
											? { enabled: false, lastError: null, lastErrorAt: null }
											: recovered
												? { enabled: true }
												: undefined),
										updatedAt: now,
									}
									const key = `${settingsJson}|${quantilesAvailable}|${disabled ? "false" : recovered ? "true" : ""}`
									const group = updates.get(key)
									if (group) group.ids.push(row.id)
									else updates.set(key, { ids: [row.id], set })
								}
								yield* Effect.forEach(
									updates.values(),
									(group) => updateRows(group.ids, group.set),
									{
										discard: true,
									},
								)
								return { ...state, wrote: state.wrote || updates.size > 0 }
							}),
			)
			return outcome.wrote
		})

		// Ingest — via the gateway, so per-org routing (managed Tinybird vs BYO
		// ClickHouse), schema-version gating, WAL durability, and Autumn metering
		// all apply exactly as they do for the org's own telemetry.

		/**
		 * The org's public ingest key (`maple_pk_*`), minted on first use. The gateway resolves the
		 * owning org from it and routes accordingly — that key is the only org attribution needed.
		 */
		const getOrgIngestKey = (orgId: OrgId) =>
			ingestKeys.getOrCreate(orgId, SYSTEM_USER_ID).pipe(Effect.map((keys) => keys.publicKey))

		/**
		 * Ship a chunk's metric rows to the ingest gateway as one OTLP/JSON request. Non-2xx and
		 * transport failures surface as {@link IntegrationsUpstreamError} so the poll loop records
		 * them and retries next tick (the watermark only advances on success). Returns the row count,
		 * or {@link IngestRefused} when the gateway refuses the org (billing or a refused key).
		 */
		const emitMetrics = Effect.fnUntraced(function* (
			ingestKey: string,
			rows: CloudflareMetricRows,
			sourceId: string | undefined,
		) {
			const total = rows.sumRows.length + rows.gaugeRows.length
			if (total === 0) return 0
			const payload = metricRowsToOtlp(rows.sumRows, rows.gaugeRows, { sourceId })
			return yield* ingest
				.send({ signal: "metrics", ingestKey, payload, label: "Cloudflare metrics" })
				.pipe(
					Effect.as(total),
					Effect.catchTag("@maple/backend/ingest/IngestSendError", (error) =>
						// 402 is billing; 401/403 is the org's key refused (an edge block on a revoked key).
						isRefusal(error)
							? Effect.annotateCurrentSpan("maple.cloudflare.ingest_refused", true).pipe(
									Effect.as({ refused: error.message } satisfies IngestRefused),
								)
							: Effect.fail(
									new IntegrationsUpstreamError({ message: error.message, cause: error }),
								),
					),
				)
		})

		/**
		 * One poll step: query a batched document's window, attribute GraphQL-level errors to their
		 * owning selections (quantile downgrade / dataset disabled / failure per part), decode and
		 * map the clean parts, ingest them as one gateway batch, advance each clean part's frontier.
		 * With a single part this is exactly the old single-dataset behavior.
		 */
		const runDatasetChunk = Effect.fnUntraced(function* (
			item: WorkItem,
			context: {
				readonly orgId: OrgId
				readonly accountId: string
				readonly accessToken: string
				readonly ingestKey: string
				readonly sourceId: string | undefined
				readonly liveScripts: ReadonlySet<string> | null
			},
			now: number,
		) {
			const selections = Arr.map(item.parts, (part) =>
				part.dataset.selection({ withQuantiles: item.withQuantiles }),
			)
			const zoneTags =
				item.scope === "zone"
					? [
							...new Set(
								Arr.flatMap(item.parts, (part) => Arr.map(part.rows, (row) => row.zoneId)),
							),
						].sort()
					: null
			const result = yield* graphqlQuery(
				context.accessToken,
				{
					query:
						item.scope === "zone"
							? zoneAnalyticsDocument(selections)
							: accountAnalyticsDocument(selections),
					variables: {
						...(zoneTags == null ? { accountTag: context.accountId } : { zoneTags }),
						start: toGraphqlTime(item.window.start),
						end: toGraphqlTime(item.window.end),
					},
				},
				apiBaseUrl,
			)

			// Rate limiting is decided over the WHOLE error set before attribution: the budget belongs
			// to the Cloudflare account, so per-part attribution would multiply one cause into one
			// failure per dataset × zone-chunk. Collapse to a single quiet outcome instead.
			if (result.errors.length > 0 && classifyGraphqlErrors(result.errors, []) === "rate-limited") {
				return documentRateLimited(item, graphqlErrorMessage(result.errors))
			}

			const errorsByPart = new Map<WorkPart, CloudflareGraphqlError[]>()
			const unattributed: CloudflareGraphqlError[] = []
			for (const error of result.errors) {
				const part = partForError(error, item.parts)
				if (part == null) {
					unattributed.push(error)
					continue
				}
				const list = errorsByPart.get(part)
				if (list) list.push(error)
				else errorsByPart.set(part, [error])
			}

			// Unattributable errors apply to EVERY part; each part classifies its error set with its
			// own quantile needles, so a per-plan degradation only downgrades/disables the dataset
			// that owns the failing selection. `rateLimited` stops the pass at that part.
			const classified = yield* Effect.reduce(
				item.parts,
				(): {
					readonly results: ReadonlyArray<PartResult>
					readonly failedParts: ReadonlySet<WorkPart>
					readonly rateLimited: string | null
				} => ({ results: [], failedParts: new Set(), rateLimited: null }),
				(state, part) =>
					Effect.gen(function* () {
						if (state.rateLimited !== null) return state
						const attributed = errorsByPart.get(part) ?? []
						const partErrors = [...attributed, ...unattributed]
						if (partErrors.length === 0) return state
						const failed = { ...state, failedParts: new Set([...state.failedParts, part]) }
						const rowIds = Arr.map(part.rows, (row) => row.id)
						const partKind = classifyGraphqlErrors(partErrors, part.dataset.quantileNeedles)
						// Disabling is destructive (the dataset stops polling until settings/reconnect
						// re-enable it), so a "disabled"-shaped error that ISN'T attributable to this part's
						// own selection must not cascade across a batched document — one ambiguous error would
						// silently kill every healthy sibling dataset. With a single part the attribution is
						// unambiguous (exactly the old single-dataset behavior); otherwise:
						//   • expected plan-gating ("does not have access to the path/field" / "access
						//     controls") → skip this part silently and retry next round (no disable, no
						//     telemetry). Cloudflare voids the whole batched document when any one selection is
						//     gated, so an unattributed gating error tells us nothing about THIS part — treating
						//     it as a failure is exactly what floods the error pipeline with expected noise.
						//   • anything else → degrade to a retryable failure and let a properly-attributed
						//     error (or the settings probe) do the disabling.
						const ambiguousDisable =
							partKind === "disabled" && attributed.length === 0 && item.parts.length > 1
						if (
							ambiguousDisable &&
							Arr.some(partErrors, (error) => isPlanGatedMessage(error.message))
						) {
							return failed
						}
						const kind = ambiguousDisable ? "other" : partKind
						const withResult = (outcome: PollOutcome) => ({
							...failed,
							results: [...failed.results, { part, outcome }],
						})
						if (kind === "quantiles-unavailable") {
							yield* updateRows(rowIds, { quantilesAvailable: false, updatedAt: now })
							// The next round rebuilds the document without the quantile fields — retry.
							return withResult({ kind: "quantiles-downgraded" })
						}
						if (kind === "disabled") {
							// `disabled` is an expected per-plan degradation (the dataset isn't available on
							// this tenant's plan), not an incident — record health quietly and stop polling it.
							yield* recordError(rowIds, graphqlErrorMessage(partErrors), now, {
								disable: true,
							})
							return withResult({ kind: "disabled" })
						}
						if (kind === "rate-limited") {
							// Unreachable in practice — each part's error set is a subset of `result.errors`,
							// which the document-level check above already collapsed. Kept so the branch stays
							// total: a rate limit is never a per-dataset failure.
							return { ...failed, rateLimited: graphqlErrorMessage(partErrors) }
						}
						// authz / other → a genuine failure. Hand it to the org-loop seam, which records
						// health AND emits telemetry.
						return withResult(
							failedOutcome({
								scope: part.dataset.scope,
								datasetId: part.dataset.id,
								kind,
								message: graphqlErrorMessage(partErrors),
								rowIds,
							}),
						)
					}),
			)
			if (classified.rateLimited !== null) return documentRateLimited(item, classified.rateLimited)
			const results = [...classified.results]

			const cleanParts = Arr.filter(item.parts, (part) => !classified.failedParts.has(part))
			if (cleanParts.length === 0) return results
			if (result.data == null) {
				// A null data with NO errors is an upstream contract break.
				if (result.errors.length === 0) {
					return yield* decodeError("batched")
				}
				// Every error is attributed to a failed part (an unattributed one fails every part), so
				// Cloudflare voided the clean siblings' data on another part's account. The caller
				// re-queries them without it; failing them here starved them for as long as it failed.
				const voided = Arr.map(cleanParts, (part): PartResult => ({
					part,
					outcome: { kind: "voided" },
				}))
				return [...results, ...voided]
			}

			const mapContext = (row: CloudflareAnalyticsStateRow) => ({
				orgId: context.orgId,
				accountId: context.accountId,
				row,
				liveScripts: context.liveScripts,
			})
			const mappedAccount = Effect.gen(function* () {
				const envelope = yield* decodeAccountAnalyticsEnvelope(result.data).pipe(
					Effect.mapError(() => decodeError("account")),
				)
				const node = envelope.viewer.accounts?.[0]
				const targets = Arr.flatMap(cleanParts, (part) => {
					const row = part.rows[0]
					return node === undefined || row === undefined ? [] : [{ part, row, node }]
				})
				return yield* Effect.forEach(targets, ({ part, row, node }) =>
					part.dataset.mapNode(node, mapContext(row)).pipe(Effect.map((rows) => ({ part, rows }))),
				)
			})
			const mappedZone = Effect.gen(function* () {
				const envelope = yield* decodeZoneAnalyticsEnvelope(result.data).pipe(
					Effect.mapError(() => decodeError("zone")),
				)
				const nodeByTag = new Map<string, unknown>()
				for (const node of envelope.viewer.zones ?? []) {
					const tag = decodeZoneTagOption(node)
					if (Option.isSome(tag)) nodeByTag.set(tag.value.zoneTag, node)
				}
				const targets = Arr.flatMap(cleanParts, (part) =>
					Arr.flatMap(part.rows, (row) => {
						const node = nodeByTag.get(row.zoneId)
						return node === undefined ? [] : [{ part, row, node }]
					}),
				)
				return yield* Effect.forEach(targets, ({ part, row, node }) =>
					part.dataset.mapNode(node, mapContext(row)).pipe(Effect.map((rows) => ({ part, rows }))),
				)
			})
			const mapped = item.scope === "zone" ? yield* mappedZone : yield* mappedAccount
			const combined: CloudflareMetricRows = {
				sumRows: Arr.flatMap(mapped, ({ rows }) => rows.sumRows),
				gaugeRows: Arr.flatMap(mapped, ({ rows }) => rows.gaugeRows),
			}
			const ingestedFor = (part: WorkPart) =>
				Arr.reduce(
					Arr.filter(mapped, (entry) => entry.part === part),
					0,
					(sum, { rows }) => sum + rows.sumRows.length + rows.gaugeRows.length,
				)

			const emitted = yield* emitMetrics(context.ingestKey, combined, context.sourceId)
			if (typeof emitted !== "number") return documentPlanBlocked(item, emitted.refused)
			// Frontiers only advance after the gateway accepted the batch above.
			const advanced = yield* Effect.forEach(cleanParts, (part) => {
				const rowIds = Arr.map(part.rows, (row) => row.id)
				return (
					item.phase === "head"
						? advanceHead(rowIds, item.window.end, item.window.start, now)
						: advanceBackfill(rowIds, item.window.start, now)
				).pipe(
					Effect.as<PartResult>({
						part,
						outcome: { kind: "advanced", ingested: ingestedFor(part) },
					}),
				)
			})
			return [...results, ...advanced]
		})

		/** The traced chunk poll: names what it polls up front and what came of it at the end. */
		const pollDatasetChunk = Effect.fn("CloudflareAnalyticsService.pollDatasetChunk")(function* (
			item: WorkItem,
			context: Parameters<typeof runDatasetChunk>[1],
			now: number,
		) {
			yield* Effect.annotateCurrentSpan(chunkSpanAttributes(item, context.accountId, now))
			const results = yield* runDatasetChunk(item, context, now)
			yield* Effect.annotateCurrentSpan(chunkOutcomeAttributes(results))
			return results
		})

		/**
		 * Upsert the org's Hyperdrive configs by `(orgId, configId)` and soft-delete rows whose
		 * config disappeared upstream — mirrors the PlanetScale inventory reconcile so identity
		 * is kept if a config re-appears.
		 */
		const reconcileHyperdriveConfigs = Effect.fn("CloudflareAnalyticsService.reconcileHyperdriveConfigs")(
			function* (
				orgId: OrgId,
				accountId: string,
				configs: ReadonlyArray<CloudflareHyperdriveConfig>,
				now: number,
				configsTruncated: boolean,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"maple.cloudflare.account_id": accountId,
					"maple.cloudflare.hyperdrive_config_count": configs.length,
				})
				const dedupedConfigs = Array.from(
					new Map(Arr.map(configs, (config) => [config.id, config])).values(),
				)
				const upstreamIds = Arr.map(dedupedConfigs, (config) => config.id)

				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* Effect.forEach(
								Arr.chunksOf(dedupedConfigs, 250),
								(chunk) =>
									db.run(
										PG.insertInto(CloudflareHyperdriveConfigs)
											.values(
												Arr.map(chunk, (config) => ({
													id: randomUUID(),
													orgId,
													accountId,
													configId: config.id,
													name: config.name,
													originHost: config.origin.host,
													originPort: config.origin.port,
													originScheme: config.origin.scheme,
													originDatabase: config.origin.database,
													originUser: config.origin.user,
													deletedAt: null,
													createdAt: now,
													updatedAt: now,
												})),
											)
											.onConflictDoUpdate({
												target: ["orgId", "configId"],
												set: (_, excluded) => ({
													accountId: excluded.accountId,
													name: excluded.name,
													originHost: excluded.originHost,
													originPort: excluded.originPort,
													originScheme: excluded.originScheme,
													originDatabase: excluded.originDatabase,
													originUser: excluded.originUser,
													deletedAt: null,
													updatedAt: excluded.updatedAt,
												}),
											}),
									),
								{ discard: true },
							)

							// Soft-delete only THIS account's vanished configs — a sibling account's inventory
							// is invisible to this listing and must not be reaped by it. Pre-multi-account rows
							// (null accountId) are adopted by whichever account's reconcile still sees them.
							// Never off a truncated listing: a config past the cap was unseen, not removed.
							if (!configsTruncated) {
								yield* db.run(
									PG.update(CloudflareHyperdriveConfigs)
										.set({ deletedAt: now, updatedAt: now })
										.where(($) => [
											$.orgId.eq(orgId),
											$.deletedAt.isNull(),
											PG.or($.accountId.isNull(), $.accountId.eq(accountId)),
											upstreamIds.length > 0 ? PG.notInList($.configId, upstreamIds) : undefined,
										]),
								)
							}
						}),
					),
				)
			},
		)

		const listHyperdriveConfigsForOrg = Effect.fn("CloudflareAnalyticsService.listHyperdriveConfigs")(
			function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan("orgId", orgId)
				return yield* dbExecute((db) =>
					db.run(
						PG.from(CloudflareHyperdriveConfigs)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.deletedAt.isNull()]),
					),
				)
			},
		)

		/** One connection's (org × account) poll summary — merged into the org summary. */
		interface PollConnectionSummary {
			readonly accountId: string
			readonly skipped: string | null
			readonly callsMade: number
			readonly rowsIngested: number
			readonly failures: ReadonlyArray<DatasetPollFailure>
			/** Cloudflare's rate limiter refused this account this tick; the org's cap halves. */
			readonly rateLimited: boolean
			/** Why the account could not be read at all; `revoked` means the grant is gone. */
			readonly issue: { readonly message: string; readonly revoked: boolean } | null
		}

		const pollConnection = Effect.fn("CloudflareAnalyticsService.pollConnection")(function* (
			orgId: OrgId,
			accountId: string,
			// Shared across every account of the grant — Cloudflare meters the grant's holder, so
			// a per-account budget would multiply a tick's calls by the account count.
			budget: Ref.Ref<number>,
			// The running total this account may spend up to; the rest is reserved for siblings
			// polled after it (see `planAccountBudgets`).
			callLimit: number,
			// The org's ingest refusal this tick: every account posts with the same org key, so
			// one refusal holds the siblings too instead of re-posting with a refused key.
			orgRefusal: Ref.Ref<string | null>,
			// The grant's pull source, stamped on every resource as `maple_source_id`.
			sourceId: string | undefined,
			// Datasets of switched-off features: kept in state, never asked for.
			disabled: ReadonlySet<string>,
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.cloudflare.account_id": accountId,
				"maple.cloudflare.call_limit": callLimit,
			})
			// The budget is the grant's running total; this account's own spend is the delta, so
			// the org summary's `callsMade` stays a sum rather than counting siblings' calls again.
			const callsAtStart = yield* Ref.get(budget)
			// A skip used to be silent — the reason only ever landed in the returned summary, which
			// nothing read for a plain tick. Annotating the poll span means every skip is now
			// visible on the trace even when the tick rollup below doesn't (yet) escalate it.
			const skip = (reason: string, issue: PollConnectionSummary["issue"] = null) =>
				Effect.annotateCurrentSpan({
					"maple.cloudflare.skip_reason": reason,
					"maple.cloudflare.calls": 0,
					"maple.cloudflare.rows_ingested": 0,
				}).pipe(
					Effect.as({
						accountId,
						skipped: reason,
						callsMade: 0,
						rowsIngested: 0,
						failures: [],
						rateLimited: false,
						issue,
					} satisfies PollConnectionSummary),
				)

			const now = yield* Clock.currentTimeMillis

			// One connection read resolves connected-ness, capability (scope), and a fresh token.
			const tokenResult = yield* Effect.result(oauth.getValidAccessToken(orgId, accountId))
			if (
				Result.isFailure(tokenResult) &&
				Schema.is(IntegrationsNotConnectedError)(tokenResult.failure)
			) {
				return yield* skip("not connected")
			}

			// Claim the tick lease; the anchor row is created lazily the first time a connection
			// is polled. Leases are per account, so sibling accounts of one org tick independently.
			const anchor = yield* claimLease(orgId, accountId, now).pipe(
				Effect.filterOrElse(Predicate.isNotNull, () =>
					ensureAccountRows(orgId, accountId, now).pipe(
						Effect.andThen(claimLease(orgId, accountId, now)),
					),
				),
			)
			if (anchor === null) {
				// A sibling tick may have written a backoff after this tick planned; name it.
				const accountRows = yield* loadStateRows(orgId, accountId)
				const stored = Arr.findFirst(
					accountRows,
					(row) => row.dataset === WORKERS_DATASET && row.zoneId === "" && isBackedOff(row, now),
				)
				if (Option.isNone(stored)) return yield* skip("lease held by another tick")
				yield* Effect.annotateCurrentSpan({
					"maple.cloudflare.poll_outcome": "backoff",
					"maple.cloudflare.backoff_reason": stored.value.backoffReason ?? "",
				})
				return yield* skip(`backoff: ${stored.value.backoffReason ?? "unknown"}`)
			}

			// Set when Cloudflare's GraphQL rate limiter refuses the account. Lives outside the body
			// below so the finalizer can turn it into a backoff or a lease hold.
			const rateLimitedRef = yield* Ref.make(false)
			// Set when ingest refuses this org's metrics (401/402/403). It ends the tick, since
			// every remaining document would rediscover the same org-level condition, and the
			// finalizer escalates the connection's backoff so the next ticks skip it too.
			const deliveryBlockedRef = yield* Ref.make(false)
			// Analytics documents Cloudflare answered without rate limiting, and rows the gateway
			// accepted: together they decide whether a stored backoff clears (`backoffAfterPoll`).
			const answeredCallsRef = yield* Ref.make(0)
			const rowsIngestedRef = yield* Ref.make(0)

			return yield* Effect.gen(function* () {
				const refusal = yield* Ref.get(orgRefusal)
				if (refusal !== null) {
					yield* recordConnectionError(orgId, accountId, refusal, now)
					yield* Ref.set(deliveryBlockedRef, true)
					return yield* skip("ingest refused the org")
				}
				// Token failures: revocation disables the connection's rows until reconnect;
				// transient upstream failures record and retry next tick.
				if (Result.isFailure(tokenResult)) {
					const error = tokenResult.failure
					if (Schema.is(IntegrationsRevokedError)(error)) {
						yield* oauth.markConnectionRevoked(orgId, accountId)
					}
					yield* recordConnectionError(orgId, accountId, error.message, now, {
						disable: Schema.is(IntegrationsRevokedError)(error),
					})
					const revoked = Schema.is(IntegrationsRevokedError)(error)
					return yield* skip(`token unavailable: ${error._tag}`, {
						message: revoked ? GRANT_REVOKED_REASON : error.message,
						revoked,
					})
				}
				const { accessToken, scope } = tokenResult.success

				if (!hasAnalyticsScopes(scope)) {
					yield* recordConnectionError(orgId, accountId, MISSING_SCOPES_ERROR, now)
					return yield* skip("missing analytics scopes", {
						message: MISSING_SCOPES_ERROR,
						revoked: false,
					})
				}

				// Zone discovery (REST pagination) is hourly-TTL'd on the anchor row; ticks in
				// between reuse the reconciled state rows.
				let rows: CloudflareAnalyticsStateRow[]
				let liveScripts = parseLiveScripts(anchor.liveScriptsJson)
				if (anchor.discoveredAt == null || now - anchor.discoveredAt > DISCOVERY_TTL_MS) {
					const zonesResult = yield* Effect.result(listZones(accessToken, accountId, apiBaseUrl))
					if (Result.isFailure(zonesResult)) {
						const error = zonesResult.failure
						// A 401/403 on an ACCOUNT-scoped call means Maple lost access to this
						// account, not that the grant died — losing an account must not stamp the
						// shared connection revoked and stop the grant's other accounts. Disabling
						// this account's rows is what stops it being re-polled; only a failed token
						// refresh (above) is grant-wide.
						yield* recordConnectionError(orgId, accountId, error.message, now, {
							disable: Schema.is(IntegrationsRevokedError)(error),
						})
						return yield* skip(`zone discovery failed: ${error._tag}`, {
							message: error.message,
							revoked: false,
						})
					}
					// Newly-registered account datasets get their rows on the discovery cadence —
					// before reconcileZones, whose loadStateRows picks them up for this tick.
					yield* ensureAccountRows(orgId, accountId, now)
					rows = yield* reconcileZones(
						orgId,
						accountId,
						zonesResult.success.items,
						anchor.id,
						now,
						zonesResult.success.truncated,
					)
					// Workers off: no Worker or Hyperdrive listing either, only zone discovery.
					if (!disabled.has(WORKERS_DATASET)) {
						// Script enumeration rides the same discovery TTL. It filters deleted scripts out of
						// the workers dataset; a failure (typically a pre-workers-scripts.read grant) degrades
						// open: emit everything rather than wedge the org, and keep the last known set.
						const scriptsResult = yield* Effect.result(
							listWorkerScripts(accessToken, accountId, apiBaseUrl),
						)
						if (Result.isFailure(scriptsResult)) {
							yield* Effect.logWarning("cloudflare-analytics script enumeration failed", {
								orgId,
								errorTag: scriptsResult.failure._tag,
								error: scriptsResult.failure.message,
							})
						} else if (scriptsResult.success.truncated) {
							// More live scripts exist than the enumeration cap. An incomplete
							// membership set would silently drop valid Worker metrics, so
							// degrade open: no filter, and clear the persisted set so later
							// ticks don't filter on a stale one either.
							yield* Effect.logWarning("cloudflare-analytics script enumeration truncated", {
								orgId,
								scriptCount: scriptsResult.success.items.length,
							})
							liveScripts = null
							yield* updateRows([anchor.id], { liveScriptsJson: null, updatedAt: now })
						} else {
							liveScripts = new Set(scriptsResult.success.items)
							yield* updateRows([anchor.id], {
								liveScriptsJson: encodeJsonSync(scriptsResult.success.items),
								updatedAt: now,
							})
						}
						// Hyperdrive config inventory rides the same discovery TTL. It only feeds the
						// service map's "what sits behind Hyperdrive" resolution, so a failure (typically
						// a pre-hyperdrive-scope grant surfacing as IntegrationsRevokedError) degrades
						// open: log and keep the last-known rows, never disable the org's analytics.
						const hyperdriveResult = yield* Effect.result(
							listAccountHyperdriveConfigs(accessToken, accountId, apiBaseUrl),
						)
						if (Result.isFailure(hyperdriveResult)) {
							yield* Effect.logWarning("cloudflare-analytics hyperdrive discovery failed", {
								orgId,
								errorTag: hyperdriveResult.failure._tag,
								error: hyperdriveResult.failure.message,
							})
						} else {
							yield* reconcileHyperdriveConfigs(
								orgId,
								accountId,
								hyperdriveResult.success.items,
								now,
								hyperdriveResult.success.truncated,
							)
						}
					}
				} else {
					rows = yield* loadStateRows(orgId, accountId)
				}

				const collected = (all: ReadonlyArray<CloudflareAnalyticsStateRow>) =>
					Arr.filter(all, (row) => !disabled.has(row.dataset))
				const settingsWrote = yield* refreshSettings(
					accessToken,
					accountId,
					collected(rows),
					now,
					budget,
					callLimit,
				)
				if (settingsWrote) rows = yield* loadStateRows(orgId, accountId)
				// A valid connection cannot recover a dataset the upstream settings deny. Record that
				// capability using the existing cache + enabled flag, not an old OAuth/query failure.
				const unavailable = Arr.filter(rows, (row) => cloudflareDatasetUnavailable(row.settingsJson))
				yield* updateRows(
					Arr.map(
						Arr.filter(
							unavailable,
							(row) => row.enabled || row.lastError !== null || row.lastErrorAt !== null,
						),
						(row) => row.id,
					),
					{ enabled: false, lastError: null, lastErrorAt: null, updatedAt: now },
				)
				for (const row of unavailable) {
					row.enabled = false
					row.lastError = null
					row.lastErrorAt = null
				}

				// The org's public ingest key authenticates the gateway POSTs (minted on first use).
				const keyResult = yield* Effect.result(getOrgIngestKey(orgId))
				if (Result.isFailure(keyResult)) {
					yield* recordConnectionError(
						orgId,
						accountId,
						`Cloudflare ingest key unavailable: ${keyResult.failure.message}`,
						now,
					)
					return yield* skip("ingest key unavailable")
				}
				const ingestKey = keyResult.success

				// Set when Cloudflare rejects the token mid-loop — every further call would 401 too.
				const revokedRef = yield* Ref.make(false)
				// Genuine dataset failures this tick (authz/upstream/revoked/billing/other) — the seam pushes
				// here so the org summary carries a failure count and the tick can escalate.
				const datasetFailuresRef = yield* Ref.make<ReadonlyArray<DatasetPollFailure>>([])
				// Rows that failed sit out the rest of the tick: re-asking a failing dataset every round
				// while its siblings backfill costs a call and an exception event each time.
				const failedRowIdsRef = yield* Ref.make<ReadonlySet<CloudflareAnalyticsStateRow["id"]>>(
					new Set(),
				)

				// Round-based catch-up: every round advances each behind zone/dataset by one window;
				// loop until caught up or the call budget is spent (backfill resumes next tick).
				const stopped = Effect.all([
					Ref.get(revokedRef),
					Ref.get(deliveryBlockedRef),
					Ref.get(rateLimitedRef),
					Ref.get(budget),
				]).pipe(
					Effect.map(
						([revoked, deliveryBlocked, rateLimited, calls]) =>
							revoked || deliveryBlocked || rateLimited || calls >= callLimit,
					),
				)
				// One budgeted call; an exhausted budget answers with no results, like a skipped item.
				const pollItem = (item: WorkItem) =>
					Effect.gen(function* () {
						if (!(yield* takeCall(budget, callLimit))) return []
						return yield* pollDatasetChunk(
							item,
							{ orgId, accountId, accessToken, ingestKey, sourceId, liveScripts },
							now,
						).pipe(
							Effect.tap((results) =>
								Arr.some(results, ({ outcome }) => outcome.kind === "rate-limited")
									? Effect.void
									: Ref.update(answeredCallsRef, (count) => count + 1),
							),
							Effect.catchTags({
								"@maple/http/errors/IntegrationsRevokedError": (error) =>
									// Stop this connection's loop; the seam disables + records health
									// connection-wide. The grant is NOT stamped revoked: a mid-poll
									// 401/403 is account-scoped (access to this account was removed),
									// and stamping would stop the grant's other accounts too. Disabling
									// this account's rows is what keeps it from being re-polled.
									Ref.set(revokedRef, true).pipe(
										Effect.as(
											allPartsFailed(item, "revoked", error.message, {
												orgWide: true,
												disable: true,
											}),
										),
									),
								"@maple/http/errors/IntegrationsUpstreamError": (error) =>
									Effect.succeed(allPartsFailed(item, "upstream", error.message)),
							}),
						)
					})

				// Re-query the parts a failing sibling voided for as long as each pass drops a failed
				// part, so it ends within one pass per part; voided parts left over wait for the next round.
				const pollWithRequery = (item: WorkItem): ReturnType<typeof pollItem> =>
					pollItem(item).pipe(
						Effect.flatMap((results) => {
							const voided = Arr.flatMap(results, ({ part, outcome }) =>
								outcome.kind === "voided" ? [part] : [],
							)
							return stopped.pipe(
								Effect.flatMap((stop) =>
									stop || voided.length === 0 || voided.length === item.parts.length
										? Effect.succeed(results)
										: pollWithRequery({ ...item, parts: voided }).pipe(
												Effect.map((more) => [...results, ...more]),
											),
								),
							)
						}),
					)

				// One round; succeeds with whether another round should run.
				const round = Effect.gen(function* () {
					if (yield* stopped) return false
					const failedRowIds = yield* Ref.get(failedRowIdsRef)
					const work = buildWorkItems(
						Arr.filter(collected(rows), (row) => !failedRowIds.has(row.id)),
						now,
					)
					if (work.length === 0) return false
					const progressedRef = yield* Ref.make(false)

					// The stop conditions only ever turn on, so skipping each remaining item is a break.
					yield* Effect.forEach(
						work,
						(item) =>
							Effect.gen(function* () {
								if (yield* stopped) return
								// The round was planned up front: a row that failed earlier in it (its
								// head window, say) must not be asked again for its backfill window.
								const failedRowIds = yield* Ref.get(failedRowIdsRef)
								const parts = Arr.flatMap(item.parts, (part) => {
									const live = Arr.filter(part.rows, (row) => !failedRowIds.has(row.id))
									return live.length === 0 ? [] : [{ ...part, rows: live }]
								})
								if (parts.length === 0) return
								const partResults = yield* pollWithRequery({ ...item, parts })

								// Mirror the DB writes onto the in-memory rows so the next round re-plans
								// without a per-round SELECT.
								yield* Effect.forEach(
									partResults,
									({ part, outcome }) =>
										Match.value(outcome).pipe(
											Match.discriminatorsExhaustive("kind")({
												advanced: ({ ingested }) =>
													Ref.update(
														rowsIngestedRef,
														(count) => count + ingested,
													).pipe(
														Effect.andThen(Ref.set(progressedRef, true)),
														Effect.map(() => {
															if (item.phase === "head") {
																const watermark = item.window.end
																const seed = item.window.start
																for (const row of part.rows) {
																	row.watermarkAt = watermark
																	// Seed the backfill frontier once (mirrors advanceHead's
																	// isNull guard) so this tick's later rounds plan history.
																	if (row.backfillAt == null)
																		row.backfillAt = seed
																}
															} else {
																const frontier = item.window.start
																for (const row of part.rows)
																	row.backfillAt = frontier
															}
														}),
													),
												"quantiles-downgraded": () =>
													Ref.set(progressedRef, true).pipe(
														Effect.andThen(
															Effect.sync(() => {
																for (const row of part.rows)
																	row.quantilesAvailable = false
															}),
														),
													),
												disabled: () =>
													Effect.sync(() => {
														for (const row of part.rows) row.enabled = false
													}),
												// Expected degradation, handled like `quantiles-downgraded`: a warning and a
												// span attribute, NOT an exception event. Nothing is written to the state
												// rows — the windows simply didn't advance and are retried after the
												// backoff, and stamping `lastError` would surface our own pacing as a
												// tenant-facing integration error.
												"rate-limited": ({ message }) =>
													Ref.get(answeredCallsRef).pipe(
														Effect.flatMap((answeredCalls) =>
															Effect.logWarning(
																"cloudflare-analytics rate limited by Cloudflare",
																{
																	orgId,
																	dataset: part.dataset.id,
																	answeredCalls,
																	error: message,
																},
															),
														),
														Effect.andThen(
															Effect.annotateCurrentSpan({
																"maple.cloudflare.poll_outcome":
																	"rate_limited",
																"maple.cloudflare.rate_limited": true,
															}),
														),
														// Ends the org's tick: every further document would deplete the same
														// account budget, and the frontier only advances on success.
														Effect.andThen(Ref.set(rateLimitedRef, true)),
													),
												// Billing or a refused key, not a failure: the tenant sees it on the connection's health, and
												// the org sits out the backoff instead of re-fetching windows that have
												// nowhere to land (the frontier only advances on acceptance).
												"plan-blocked": ({ message }) =>
													recordConnectionError(
														orgId,
														accountId,
														message,
														now,
													).pipe(
														Effect.andThen(
															Effect.logWarning(
																"cloudflare-analytics ingest refused the org",
																{
																	orgId,
																	accountId,
																	error: message,
																},
															),
														),
														Effect.andThen(
															Effect.annotateCurrentSpan(
																"maple.cloudflare.poll_outcome",
																"plan_blocked",
															),
														),
														Effect.andThen(Ref.set(deliveryBlockedRef, true)),
														Effect.andThen(Ref.set(orgRefusal, message)),
													),
												// Not advanced and not failed: re-queried above or next round.
												voided: () => Effect.void,
												// The one seam: record health to Postgres AND emit an observable signal.
												failed: ({ failure }) =>
													Effect.gen(function* () {
														if (failure.orgWide) {
															yield* recordConnectionError(
																orgId,
																accountId,
																failure.message,
																now,
																{
																	disable: failure.disable === true,
																},
															)
															for (const row of rows)
																if (failure.disable) row.enabled = false
														} else {
															yield* recordError(
																failure.rowIds,
																failure.message,
																now,
																{
																	disable: failure.disable === true,
																},
															)
														}
														yield* observeDatasetFailure(orgId, failure)
														yield* Ref.update(datasetFailuresRef, (failures) => [
															...failures,
															failure,
														])
														yield* Ref.update(
															failedRowIdsRef,
															(ids) => new Set([...ids, ...failure.rowIds]),
														)
													}),
											}),
										),
									{ discard: true },
								)
							}),
						{ discard: true },
					)

					return yield* Ref.get(progressedRef)
				})
				yield* Effect.repeat(round, { while: (again) => again })

				// Why the loop ended and what it left behind: an account that ends with pending work
				// on "budget_exhausted" spent its share (see `call_limit` and `budget_used_before`).
				const [revoked, deliveryBlocked, rateLimited] = yield* Effect.all([
					Ref.get(revokedRef),
					Ref.get(deliveryBlockedRef),
					Ref.get(rateLimitedRef),
				])
				const pendingItems = buildWorkItems(collected(rows), now).length
				const stopReason: PollStopReason = revoked
					? "revoked"
					: deliveryBlocked
						? "ingest_refused"
						: rateLimited
							? "rate_limited"
							: pendingItems === 0
								? "caught_up"
								: (yield* Ref.get(budget)) >= callLimit
									? "budget_exhausted"
									: "no_progress"
				const lags = datasetLags(rows, now)
				const slowest = Arr.reduce<DatasetLag, DatasetLag | null>(lags, null, (worst, lag) =>
					worst === null || lag.lagMs > worst.lagMs ? lag : worst,
				)
				yield* Effect.annotateCurrentSpan({
					"maple.cloudflare.stop_reason": stopReason,
					"maple.cloudflare.pending_items": pendingItems,
					"maple.cloudflare.budget_used_before": callsAtStart,
				})
				if (slowest !== null) {
					yield* Effect.annotateCurrentSpan({
						"maple.cloudflare.max_lag_ms": slowest.lagMs,
						"maple.cloudflare.max_lag_dataset": slowest.dataset,
						"maple.cloudflare.max_lag_zone": slowest.zoneName ?? "",
					})
				}
				yield* Effect.forEach(
					lags,
					(lag) =>
						Metric.update(
							Metric.withAttributes(CloudflareAnalyticsMetrics.datasetLagSeconds, {
								org_id: orgId,
								account_id: accountId,
								dataset: lag.dataset,
							}),
							Math.round(lag.lagMs / 1000),
						),
					{ discard: true },
				)

				const rowsIngested = yield* Ref.get(rowsIngestedRef)
				const callsMade = (yield* Ref.get(budget)) - callsAtStart
				const datasetFailures = yield* Ref.get(datasetFailuresRef)
				// Metrics ship through the ingest gateway (see emitMetrics), so Autumn metering
				// happens there — no self-report here.
				yield* Effect.annotateCurrentSpan({
					"maple.cloudflare.calls": callsMade,
					"maple.cloudflare.rows_ingested": rowsIngested,
					"maple.cloudflare.dataset_failures": datasetFailures.length,
				})
				return {
					accountId,
					skipped: null,
					callsMade,
					rowsIngested,
					failures: datasetFailures,
					rateLimited,
					issue: null,
				} satisfies PollConnectionSummary
			}).pipe(
				Effect.ensuring(
					Effect.gen(function* () {
						const [end, rateLimited, deliveryBlocked, answeredCalls, rowsIngested] =
							yield* Effect.all([
								Clock.currentTimeMillis,
								Ref.get(rateLimitedRef),
								Ref.get(deliveryBlockedRef),
								Ref.get(answeredCallsRef),
								Ref.get(rowsIngestedRef),
							])
						const backoff = backoffAfterPoll(
							anchor,
							{ deliveryBlocked, rateLimited, answeredCalls, rowsIngested },
							end,
						)
						if (backoff !== null) {
							yield* Effect.annotateCurrentSpan({
								"maple.cloudflare.backoff_reason": backoff.backoffReason ?? "cleared",
								"maple.cloudflare.backoff_streak": backoff.backoffStreak,
							})
						}
						// Any rate limit takes the short lease hold, so the next-but-one tick retries.
						const rateLimitHold = rateLimited && !deliveryBlocked
						yield* releaseLease(
							orgId,
							accountId,
							end,
							anchor.leaseUntil,
							rateLimitHold ? end + RATE_LIMIT_BACKOFF_MS : undefined,
							backoff ?? undefined,
						)
					}).pipe(
						// The ensuring must never fail (that would mask whatever this tick actually did),
						// but a failed write here can wedge the connection behind a lease until the
						// corrupt-lease escape hatch reclaims it, so log loudly instead of ignoring it.
						Effect.catchCause((cause) =>
							Effect.logWarning("cloudflare-analytics lease release failed", {
								orgId,
								accountId,
								error: summarizeCause(cause),
							}),
						),
					),
				),
			)
		})

		/** A connection sitting out its backoff: traced like a poll so the outcome is countable, no upstream call. */
		const skipBackedOffConnection = Effect.fn("CloudflareAnalyticsService.pollConnection")(function* (
			orgId: OrgId,
			accountId: string,
			backoff: ConnectionBackoff,
			now: number,
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.cloudflare.account_id": accountId,
				"maple.cloudflare.skip_reason": "backoff",
				"maple.cloudflare.poll_outcome": "backoff",
				"maple.cloudflare.backoff_reason": backoff.backoffReason ?? "",
				"maple.cloudflare.backoff_streak": backoff.backoffStreak,
				"maple.cloudflare.backoff_remaining_ms": (backoff.backoffUntil ?? now) - now,
				"maple.cloudflare.calls": 0,
				"maple.cloudflare.rows_ingested": 0,
			})
			return {
				accountId,
				skipped: `backoff: ${backoff.backoffReason ?? "unknown"}`,
				callsMade: 0,
				rowsIngested: 0,
				failures: [],
				rateLimited: false,
				issue: null,
			} satisfies PollConnectionSummary
		})

		// The grant's source; null while the connection is not linked yet.
		const loadSourceId = (orgId: OrgId) =>
			dbExecute((db) =>
				db.run(
					PG.from(OAuthConnections)
						.select("sourceId")
						.where(($) => [$.orgId.eq(orgId), $.provider.eq("cloudflare")])
						.limit(1),
				),
			).pipe(Effect.map(([connection]) => connection?.sourceId ?? null))

		// A paused source reads nothing; its head windows follow the clock so a resume starts at now.
		const skipPausedWindows = (orgId: OrgId, now: number) => {
			const horizon = floorToBucket(now - SAFETY_LAG_MS)
			return dbExecute((db) =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({ watermarkAt: horizon, updatedAt: now })
						.where(($) => [$.orgId.eq(orgId), $.watermarkAt.lt(horizon)]),
				),
			)
		}

		/**
		 * What a tick tells the grant's source; null when no account read anything (lease held,
		 * backoff), so a skipped tick leaves the source's last report standing.
		 */
		const sourcePollOutcome = (
			summaries: ReadonlyArray<PollConnectionSummary>,
			refusal: string | null,
			resources: SourceResourceCount | undefined,
		): SourcePollOutcome | null => {
			if (Arr.some(summaries, (summary) => summary.issue?.revoked === true)) {
				return { _tag: "Disconnected", reason: GRANT_REVOKED_REASON }
			}
			const failures = Arr.flatMap(summaries, (summary) => summary.failures)
			const error =
				refusal ??
				Option.getOrUndefined(Arr.findFirst(summaries, (summary) => summary.issue !== null))?.issue
					?.message ??
				failures[0]?.message
			if (error !== undefined) return { _tag: "Failed", error, resources }
			return Arr.some(summaries, (summary) => summary.skipped === null)
				? { _tag: "Ok", resources }
				: null
		}

		/** The polled accounts' enabled datasets, and how many failed or fell behind, as the inventory counts them. */
		const datasetHealth = (
			orgId: OrgId,
			accountIds: ReadonlySet<string>,
			disabled: ReadonlySet<string>,
			now: number,
		) =>
			loadStateRows(orgId).pipe(
				Effect.map((rows): SourceResourceCount | undefined => {
					const enabled = Arr.filter(
						rows,
						(row) => row.enabled && accountIds.has(row.accountId) && !disabled.has(row.dataset),
					)
					const unhealthy = Arr.filter(enabled, (row) => {
						const status = pollStatus(row, now, DATASET_STALE_MS)
						return status === "failing" || status === "stale"
					})
					return enabled.length >= 2
						? { total: enabled.length, unhealthy: unhealthy.length }
						: undefined
				}),
			)

		/** Best effort: a failed health report must not fail the tick it describes. */
		const reportTick = (sourceId: SourceId | null, outcome: SourcePollOutcome, now: number) =>
			dbExecute((db) => reportPoll(db, sourceId, outcome, now)).pipe(
				Effect.catchTag("@maple/http/errors/IntegrationsPersistenceError", (error) =>
					Effect.logWarning("cloudflare-analytics source health report failed").pipe(
						Effect.annotateLogs({ sourceId, error: error.message }),
					),
				),
			)

		/**
		 * Poll every connected account of one org, sequentially, sharing ONE call budget —
		 * Cloudflare meters the grant's holder, not the individual accounts, so a per-account
		 * budget would multiply a tick's calls by the account count. `planAccountBudgets` sets the
		 * order and each account's share so no account starves its siblings. Revoked and
		 * scope-incapable connections are skipped without touching their state rows
		 * (the status endpoint already surfaces both conditions per account).
		 */
		const pollOrg = Effect.fn("CloudflareAnalyticsService.pollOrg")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			const linkedSource = yield* loadSourceId(orgId)
			const startedAt = yield* Clock.currentTimeMillis
			if (yield* dbExecute((db) => isSourcePaused(db, linkedSource, startedAt))) {
				yield* skipPausedWindows(orgId, startedAt)
				yield* Effect.annotateCurrentSpan("maple.cloudflare.skip_reason", "source paused")
				return {
					orgId,
					skipped: "source paused",
					callsMade: 0,
					rowsIngested: 0,
					failures: [],
				} satisfies PollOrgSummary
			}
			const features = yield* loadFeatures(orgId)
			if (!anyFeatureOn(features)) {
				yield* Effect.annotateCurrentSpan("maple.cloudflare.skip_reason", "every feature off")
				return {
					orgId,
					skipped: "every feature off",
					callsMade: 0,
					rowsIngested: 0,
					failures: [],
				} satisfies PollOrgSummary
			}
			const disabled = disabledDatasets(features)
			const status = yield* oauth.getStatus(orgId)
			// One budget for the whole grant, spent by the accounts in planned order.
			const budget = yield* Ref.make(0)
			const orgRefusal = yield* Ref.make<string | null>(null)
			const canPoll = (account: (typeof status.accounts)[number]) =>
				!account.revoked && hasAnalyticsScopes(account.scope)
			const pollable = Arr.filter(status.accounts, canPoll)
			const incapable = Arr.filter(status.accounts, (account) => !canPoll(account))
			// Revocation is grant-wide (one token), but record it per account so the tick
			// rollup names the real cause instead of falling through to "not connected".
			const skipped = Arr.map(incapable, (account): PollConnectionSummary => ({
				accountId: account.accountId,
				skipped: account.revoked ? "revoked" : "missing analytics scopes",
				callsMade: 0,
				rowsIngested: 0,
				failures: [],
				rateLimited: false,
				issue: account.revoked
					? { message: GRANT_REVOKED_REASON, revoked: true }
					: { message: MISSING_SCOPES_ERROR, revoked: false },
			}))
			const stateRows = pollable.length === 0 ? [] : yield* loadStateRows(orgId)
			const grantCap = grantCapOf(stateRows)
			const planNow = pollable.length === 0 ? 0 : yield* Clock.currentTimeMillis
			// A backed-off account makes no call this tick and reserves no share of the budget.
			const pollableIds = new Set(Arr.map(pollable, (account) => account.accountId))
			const backoffs = new Map(
				Arr.flatMap(stateRows, (row) =>
					row.dataset === WORKERS_DATASET &&
					row.zoneId === "" &&
					pollableIds.has(row.accountId) &&
					isBackedOff(row, planNow)
						? [[row.accountId, row] as const]
						: [],
				),
			)
			const zoneSettings = yield* loadZoneSettings(orgId)
			const plan =
				pollable.length === 0
					? []
					: planAccountBudgets(
							Arr.filter(
								Arr.map(pollable, (account) => account.accountId),
								(accountId) => !backoffs.has(accountId),
							),
							Arr.filter(stateRows, (row) => !disabled.has(row.dataset)),
							planNow,
							grantCap,
							zoneSettings,
						)
			const sourceId = stampedSourceId(linkedSource)
			const backedOff = yield* Effect.forEach(backoffs, ([accountId, backoff]) =>
				skipBackedOffConnection(orgId, accountId, backoff, planNow),
			)
			const polled = [
				...backedOff,
				...(yield* Effect.forEach(plan, ({ accountId, callLimit }) =>
					pollConnection(orgId, accountId, budget, callLimit, orgRefusal, sourceId, disabled),
				)),
			]
			// A tick where every account skipped (e.g. still sitting out a backoff) says nothing
			// about the limit, so the cap only moves after a tick that actually polled.
			if (Arr.some(polled, (summary) => summary.skipped === null)) {
				const nextCap = nextGrantCap(grantCap, {
					rateLimited: Arr.some(polled, (summary) => summary.rateLimited),
					callsMade: yield* Ref.get(budget),
				})
				yield* Effect.annotateCurrentSpan({
					"maple.cloudflare.grant_cap": grantCap,
					"maple.cloudflare.grant_cap_next": nextCap,
				})
				if (nextCap !== grantCap) yield* storeGrantCap(orgId, nextCap)
			}
			const summaries = [...skipped, ...polled]
			const reportedAt = yield* Clock.currentTimeMillis
			const resources = Arr.some(polled, (summary) => summary.skipped === null)
				? yield* datasetHealth(
						orgId,
						new Set(Arr.map(pollable, (account) => account.accountId)),
						disabled,
						reportedAt,
					)
				: undefined
			const refusal = yield* Ref.get(orgRefusal)
			const outcome = sourcePollOutcome(summaries, refusal, resources)
			if (outcome !== null) yield* reportTick(linkedSource, outcome, reportedAt)
			if (summaries.length === 0) {
				yield* Effect.annotateCurrentSpan("maple.cloudflare.skip_reason", "not connected")
				return {
					orgId,
					skipped: "not connected",
					callsMade: 0,
					rowsIngested: 0,
					failures: [],
				} satisfies PollOrgSummary
			}
			// The org counts as skipped only when EVERY connection skipped — a single
			// polling account keeps the org out of the zero-rows tick warning.
			const allSkipped = Arr.every(summaries, (summary) => summary.skipped != null)
			return {
				orgId,
				skipped: allSkipped
					? Arr.join(
							Arr.map(summaries, (summary) =>
								summaries.length === 1
									? (summary.skipped ?? "")
									: `${summary.accountId}: ${summary.skipped}`,
							),
							"; ",
						)
					: null,
				callsMade: Arr.reduce(summaries, 0, (sum, summary) => sum + summary.callsMade),
				rowsIngested: Arr.reduce(summaries, 0, (sum, summary) => sum + summary.rowsIngested),
				failures: Arr.flatMap(summaries, (summary) => summary.failures),
			} satisfies PollOrgSummary
		})

		const pollAllOrgs = Effect.gen(function* () {
			const connectionRows = yield* dbExecute((db) =>
				db.run(
					PG.from(OAuthConnections)
						.select("orgId", "scope")
						.distinct()
						// Revoked grants fail identically every tick until the account reconnects
						// (which clears revokedAt) — skip them instead of re-erroring forever.
						.where(($) => [$.provider.eq("cloudflare"), $.revokedAt.isNull()]),
				),
			)
			// Orgs where NO connection carries the analytics scopes can't be polled — the status
			// endpoint already surfaces that (analyticsCapable: false), so skipping them here avoids
			// rewriting the same scope error into their state rows every tick. `pollOrg` itself
			// filters incapable accounts of an otherwise-capable org.
			const capableOrgIds = new Set(
				Arr.map(
					Arr.filter(connectionRows, (row) => hasAnalyticsScopes(row.scope)),
					(row) => row.orgId,
				),
			)
			const capable = Arr.map([...capableOrgIds], (orgId) => ({ orgId }))
			// Every org's full summary, including skips: the outage that motivated this had 100%
			// of ticks skip silently for 31 hours because nothing outside pollOrg ever looked at
			// `summary.skipped`. A crashed org still appears, so the rollup below can see a crash-storm.
			const summaries = yield* pollFleet(capable, (row) => pollOrg(decodeOrgId(row.orgId)), {
				message: "cloudflare-analytics org poll failed",
				annotations: (row) => ({ orgId: row.orgId }),
				fallback: (row): PollOrgSummary => ({
					orgId: decodeOrgId(row.orgId),
					skipped: "org poll failed, see the warning log for the cause",
					callsMade: 0,
					rowsIngested: 0,
					failures: [],
				}),
			})
			const rowsIngested = Arr.reduce(summaries, 0, (sum, summary) => sum + summary.rowsIngested)
			const failures = Arr.reduce(summaries, 0, (sum, summary) => sum + summary.failures.length)
			const skipped = Arr.filter(summaries, (summary) => summary.skipped != null).length
			const perOrg = Arr.map(summaries, (summary) => ({
				orgId: summary.orgId,
				skipped: summary.skipped,
				callsMade: summary.callsMade,
				rowsIngested: summary.rowsIngested,
				failures: summary.failures.length,
			}))
			// Per-failure exception events + ERROR logs already fired in the seam; this is the
			// at-a-glance rollup so a failing tick doesn't read as a healthy "complete".
			if (failures > 0) {
				yield* Effect.logWarning("cloudflare-analytics tick completed with dataset failures", {
					failures,
					orgs: capable.length,
				})
			}
			// The outage that motivated this: every capable org skipped every tick, so rowsIngested
			// stayed 0 with no failures either — a tick that "completed" while doing nothing at all.
			// Surface that shape explicitly instead of relying on someone noticing a flat graph.
			// Gated on `skipped > 0` so a genuinely idle tick (orgs caught up / zero traffic —
			// zero rows with zero skips) stays quiet; crashed orgs count as skipped via the
			// synthetic summary above, and pure dataset failures already warn just before this.
			if (capable.length > 0 && rowsIngested === 0 && skipped > 0) {
				yield* Effect.logWarning("cloudflare-analytics tick ingested zero rows", {
					orgs: capable.length,
					skipped,
					reasons: Arr.map(
						Arr.filter(summaries, (summary) => summary.skipped != null),
						(summary) => ({ orgId: summary.orgId, reason: summary.skipped }),
					),
				})
			}
			return {
				orgs: capable.length,
				rowsIngested,
				failures,
				skipped,
				perOrg,
			} satisfies PollAllOrgsSummary
		}).pipe(Effect.withSpan("CloudflareAnalyticsService.pollAllOrgs"))

		const getStatus = Effect.fn("CloudflareAnalyticsService.getStatus")(function* (orgId: OrgId) {
			const rows = yield* loadStateRows(orgId)
			const zoneSettings = yield* loadZoneSettings(orgId)
			const features = yield* loadFeatures(orgId)
			const disabled = disabledDatasets(features)
			const settingsOf = (accountId: string) => zoneSettings.get(accountId) ?? WATCH_ALL_ZONES
			// A switched-off feature reads as not collecting, so its rows never look stalled.
			const toZone = (row: CloudflareAnalyticsStateRow): CloudflareAnalyticsZoneStatusFields => ({
				id: row.zoneId,
				name: row.zoneName ?? row.zoneId,
				enabled: row.enabled && !disabled.has(row.dataset),
				watched: isZoneWatched(settingsOf(row.accountId), row.zoneId),
				lastSyncedAt: row.lastSuccessAt,
				lastError: row.lastError,
				watermarkAt: row.watermarkAt,
				backfillAt: row.backfillAt,
			})
			const toWorkers = (row: CloudflareAnalyticsStateRow): CloudflareAnalyticsWorkersStatusFields => ({
				enabled: row.enabled && !disabled.has(row.dataset),
				lastSyncedAt: row.lastSuccessAt,
				lastError: row.lastError,
				watermarkAt: row.watermarkAt,
				backfillAt: row.backfillAt,
			})
			const accountIds = [...new Set(Arr.map(rows, (row) => row.accountId))].sort()
			const accounts = Arr.map(accountIds, (accountId): CloudflareAnalyticsAccountStatus => {
				const accountRows = Arr.filter(rows, (row) => row.accountId === accountId)
				const workersRow = Option.getOrUndefined(
					Arr.findFirst(accountRows, (row) => row.dataset === WORKERS_DATASET),
				)
				return {
					accountId,
					zones: Arr.map(
						Arr.filter(accountRows, (row) => row.dataset === HTTP_DATASET),
						toZone,
					).sort((a, b) => Str.localeCompare(b.name)(a.name)),
					workers: workersRow ? toWorkers(workersRow) : null,
					watchNewZones: settingsOf(accountId).watchNewZones,
				}
			})
			// Merged legacy view: all accounts' zones (zone ids are globally unique), and the
			// first workers row — matching the single-account shape existing consumers render.
			const workersRow = Option.getOrUndefined(
				Arr.findFirst(rows, (row) => row.dataset === WORKERS_DATASET),
			)
			return {
				accounts,
				zones: Arr.map(
					Arr.filter(rows, (row) => row.dataset === HTTP_DATASET),
					toZone,
				).sort((a, b) => Str.localeCompare(b.name)(a.name)),
				workers: workersRow ? toWorkers(workersRow) : null,
			} satisfies CloudflareAnalyticsStatus
		})

		/**
		 * Warehouse-derived ingest usage for the integrations page: hourly request volume,
		 * datapoint counts, and the most recent metric timestamp per zone/Worker service.
		 * Proves end-to-end delivery (data is queryable) rather than poller bookkeeping.
		 */
		const getUsage = Effect.fn("CloudflareAnalyticsService.getUsage")(function* (orgId: OrgId) {
			const now = yield* Clock.currentTimeMillis
			const windowStart = now - USAGE_WINDOW_MS

			const connection = yield* oauth.getStatus(orgId)
			if (!connection.connected) {
				return new CloudflareUsageResponse({
					windowStart,
					windowEnd: now,
					bucketSeconds: USAGE_BUCKET_SECONDS,
					totalRequests: 0,
					previousTotalRequests: 0,
					firewallBlockedEvents: 0,
					services: [],
				})
			}

			const compiled = CH.compile(Integrations.cloudflareUsageQuery(), {
				orgId,
				bucketSeconds: USAGE_BUCKET_SECONDS,
				startTime: toWarehouseDateTime64(windowStart),
				endTime: toWarehouseDateTime64(now),
			})
			// Metrics flow through the ingest gateway, which routes each org to the SAME
			// warehouse the gateway wrote to: a BYO-CH org's own ClickHouse when it is
			// write-ready, otherwise managed Tinybird (the gateway's fallback). Mirror
			// that decision here — pin to the ingest (Tinybird) config exactly when the
			// org is NOT write-ready. Reading the org's CH unconditionally would return
			// empty for drifted/not-ready BYO-CH orgs whose metrics landed in Tinybird.
			const clickHouseReady = yield* orgClickHouse.isWarehouseWriteReady(orgId).pipe(
				Effect.mapError(
					(error) =>
						new IntegrationsPersistenceError({
							message: `Failed to resolve warehouse readiness: ${error.message}`,
						}),
				),
			)
			// Companion scalar stats (previous-24h total + firewall blocked count) share the
			// readiness decision and run concurrently with the bucketed usage query.
			const compiledStats = CH.compile(Integrations.cloudflareUsageStatsQuery(), {
				orgId,
				prevStartTime: toWarehouseDateTime64(windowStart - USAGE_WINDOW_MS),
				currentStartTime: toWarehouseDateTime64(windowStart),
				endTime: toWarehouseDateTime64(now),
			})
			const routeOptions = clickHouseReady ? {} : { route: "ingest" as const }
			const [rows, statsRows] = yield* Effect.all(
				[
					warehouse.compiledQuery(systemTenant(orgId, SYSTEM_USER_ID), compiled, {
						profile: "aggregation",
						context: "cloudflareUsage",
						...routeOptions,
					}),
					warehouse.compiledQuery(systemTenant(orgId, SYSTEM_USER_ID), compiledStats, {
						profile: "aggregation",
						context: "cloudflareUsageStats",
						...routeOptions,
					}),
				],
				{ concurrency: 2 },
			).pipe(
				Effect.mapError(
					(error) =>
						new IntegrationsPersistenceError({
							message: `Failed to load Cloudflare usage: ${error.message}`,
						}),
				),
			)
			// Single-row aggregate; absent when the org has no matching rows at all.
			const stats = statsRows[0]
			const previousTotalRequests = Math.round(stats?.previousRequests ?? 0)
			const firewallBlockedEvents = Math.round(stats?.firewallBlockedEvents ?? 0)

			interface ServiceAgg {
				buckets: Array<CloudflareUsageBucket>
				totalRequests: number
				totalDatapoints: number
				lastDataAt: number | null
			}
			const byService = new Map<string, ServiceAgg>()
			for (const row of rows) {
				const agg = byService.get(row.serviceName) ?? {
					buckets: [],
					totalRequests: 0,
					totalDatapoints: 0,
					lastDataAt: null,
				}
				// `requests`/`datapoints` are already decoded to numbers by the query's
				// derived row schema (`CHNumber` coerces ClickHouse's string-quoted 64-bit
				// ints). Round requests since counts are integers.
				const requests = Math.round(row.requests)
				const datapoints = row.datapoints
				agg.buckets.push(
					new CloudflareUsageBucket({
						bucketStart: parseWarehouseDateTime(row.bucket),
						requests,
						datapoints,
					}),
				)
				agg.totalRequests += requests
				agg.totalDatapoints += datapoints
				const lastMs = parseWarehouseDateTime(row.lastTimeUnix)
				if (Number.isFinite(lastMs)) {
					agg.lastDataAt = agg.lastDataAt == null ? lastMs : Math.max(agg.lastDataAt, lastMs)
				}
				byService.set(row.serviceName, agg)
			}

			const SERVICE_KINDS: ReadonlyArray<readonly ["worker" | "queue" | "zone", string]> = [
				["worker", WORKER_SERVICE_PREFIX],
				["queue", QUEUE_SERVICE_PREFIX],
				["zone", ZONE_SERVICE_PREFIX],
			]
			const KIND_ORDER: Record<"zone" | "worker" | "queue", number> = {
				zone: 0,
				worker: 1,
				queue: 2,
			} satisfies Record<"zone" | "worker" | "queue", number>
			const services = Arr.map([...byService.entries()], ([serviceName, agg]) => {
				const match = Option.getOrUndefined(
					Arr.findFirst(SERVICE_KINDS, ([, prefix]) => Str.startsWith(prefix)(serviceName)),
				)
				return new CloudflareServiceUsage({
					serviceName,
					kind: match?.[0] ?? ("zone" as const),
					displayName: match ? Str.slice(match[1].length)(serviceName) : serviceName,
					totalRequests: agg.totalRequests,
					totalDatapoints: agg.totalDatapoints,
					lastDataAt: agg.lastDataAt,
					buckets: agg.buckets,
				})
			}).sort((a, b) =>
				a.kind === b.kind
					? Str.localeCompare(b.displayName)(a.displayName)
					: KIND_ORDER[a.kind] - KIND_ORDER[b.kind],
			)

			return new CloudflareUsageResponse({
				windowStart,
				windowEnd: now,
				bucketSeconds: USAGE_BUCKET_SECONDS,
				totalRequests: Arr.reduce(services, 0, (sum, s) => sum + s.totalRequests),
				previousTotalRequests,
				firewallBlockedEvents,
				services,
			})
		})

		/** The full HTTP-facing integration status (connections + analytics collection state). */
		const getIntegrationStatus = Effect.fn("CloudflareAnalyticsService.getIntegrationStatus")(function* (
			orgId: OrgId,
		) {
			const connection = yield* oauth.getStatus(orgId)
			if (!connection.connected) {
				return new CloudflareIntegrationStatus({
					connected: false,
					accountId: null,
					accountName: null,
					connectedByUserId: null,
					scope: null,
					analyticsCapable: false,
					connectedAt: null,
					accounts: [],
					zones: [],
					workers: null,
					features: ALL_CLOUDFLARE_FEATURES,
				})
			}
			const analytics = yield* getStatus(orgId)
			const features = yield* loadFeatures(orgId)
			const analyticsByAccount = new Map(
				Arr.map(analytics.accounts, (account) => [account.accountId, account]),
			)
			const accounts = Arr.map(connection.accounts, (account) => {
				const accountAnalytics = analyticsByAccount.get(account.accountId)
				return new CloudflareConnectedAccountStatus({
					accountId: account.accountId,
					accountName: account.accountName,
					connectedByUserId: decodeUserIdSync(account.connectedByUserId),
					scope: account.scope,
					analyticsCapable: hasAnalyticsScopes(account.scope),
					revoked: account.revoked,
					zones: Arr.map(
						accountAnalytics?.zones ?? [],
						(zone) => new CloudflareAnalyticsZoneStatus(zone),
					),
					workers: accountAnalytics?.workers
						? new CloudflareAnalyticsWorkersStatus(accountAnalytics.workers)
						: null,
					watchNewZones: accountAnalytics?.watchNewZones ?? WATCH_ALL_ZONES.watchNewZones,
				})
			})
			// Legacy top-level view: first (oldest) connection's identity + every CONNECTED
			// account's zones. State rows of since-disconnected accounts stay in Postgres
			// (they resume the watermark on reconnect) but must not render as live zones.
			const primary = Arr.headNonEmpty(connection.accounts)
			const mergedZones = Arr.flatMap(accounts, (account) => account.zones).sort((a, b) =>
				Str.localeCompare(b.name)(a.name),
			)
			const mergedWorkers =
				Option.getOrUndefined(Arr.findFirst(accounts, (account) => account.workers != null))
					?.workers ?? null
			return new CloudflareIntegrationStatus({
				connected: true,
				accountId: primary.accountId,
				accountName: primary.accountName,
				connectedByUserId: decodeUserIdSync(primary.connectedByUserId),
				scope: primary.scope,
				analyticsCapable: Arr.some(
					accounts,
					(account) => account.analyticsCapable && !account.revoked,
				),
				connectedAt: connection.connectedAt,
				accounts,
				zones: mergedZones,
				workers: mergedWorkers,
				features,
			})
		})

		/**
		 * Recovery hook for reconnect: clears the disabled/error state a revoked-token error left
		 * behind and forces zone re-discovery on the next tick (so any zone that vanished while
		 * disconnected is immediately re-disabled again by the reconcile, rather than reappearing
		 * as falsely healthy). Reconnecting writes fresh tokens, but rows disabled by
		 * `recordOrgError(..., { disable: true })` would otherwise stay dead forever — zone rows
		 * recover via the discovery reconcile once polling resumes, but the account-scoped workers
		 * anchor row has no other re-enable path.
		 */
		const resetOrgState = Effect.fn("CloudflareAnalyticsService.resetOrgState")(function* (
			orgId: OrgId,
			accountId?: string,
		) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			if (accountId !== undefined) {
				yield* Effect.annotateCurrentSpan("maple.cloudflare.account_id", accountId)
			}
			const now = yield* Clock.currentTimeMillis
			yield* dbExecute((db) =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({
							enabled: true,
							lastError: null,
							lastErrorAt: null,
							discoveredAt: null,
							leaseUntil: null,
							...CLEARED_BACKOFF,
							updatedAt: now,
						})
						.where(($) => [
							$.orgId.eq(orgId),
							accountId === undefined ? undefined : $.accountId.eq(accountId),
						]),
				),
			)
			// Manual recovery path: also clear the revocation stamp so pollAllOrgs
			// picks the connection up again (reconnect clears it via upsertConnection,
			// but resetOrgState may be invoked without a fresh OAuth round-trip).
			// Never filtered by `accountId`: the stamp lives on the org's single grant row,
			// whose externalUserId only ever holds the grant's FIRST account — filtering by it
			// would match nothing for every other account and leave the org stuck revoked.
			yield* dbExecute((db) =>
				db.run(
					PG.update(OAuthConnections)
						.set({ revokedAt: null })
						.where(($) => [$.orgId.eq(orgId), $.provider.eq("cloudflare")]),
				),
			)
		})

		/**
		 * Store one account's zone choice and pause or resume the zones whose choice changed. Drift
		 * from a failed write or a racing tick is repaired by the next discovery pass.
		 */
		const setZoneSettings = Effect.fn("CloudflareAnalyticsService.setZoneSettings")(function* (
			orgId: OrgId,
			userId: UserId,
			update: ZoneSettingsUpdate,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.cloudflare.account_id": update.accountId })
			const accountRows = yield* loadStateRows(orgId, update.accountId)
			if (accountRows.length === 0) {
				return yield* new IntegrationsValidationError({
					message: `Cloudflare account ${update.accountId} is not connected`,
				})
			}
			const zoneRows = Arr.filter(
				accountRows,
				(row) => DATASET_BY_ID.get(row.dataset)?.scope === "zone",
			)
			const known = new Set(Arr.map(zoneRows, (row) => row.zoneId))
			const unknown = Option.getOrUndefined(
				Arr.findFirst(update.zones, (zone) => !known.has(zone.zoneId)),
			)
			if (unknown !== undefined) {
				return yield* new IntegrationsValidationError({
					message: `Zone ${unknown.zoneId} is not on Cloudflare account ${update.accountId}`,
				})
			}
			const previous =
				(yield* loadZoneSettings(orgId, update.accountId)).get(update.accountId) ?? WATCH_ALL_ZONES
			const next: ZoneWatchSettings = {
				watchNewZones: update.watchNewZones,
				zoneOverrides: Rec.fromEntries(Arr.map(update.zones, (zone) => [zone.zoneId, zone.watched])),
			}
			const now = yield* Clock.currentTimeMillis
			yield* dbExecute((db) =>
				db.run(
					PG.insertInto(CloudflareZoneSettings)
						.values({
							orgId,
							accountId: update.accountId,
							watchNewZones: next.watchNewZones,
							zoneOverrides: next.zoneOverrides,
							createdAt: now,
							updatedAt: now,
							updatedBy: userId,
						})
						.onConflictDoUpdate({
							target: ["orgId", "accountId"],
							set: () => ({
								watchNewZones: next.watchNewZones,
								zoneOverrides: next.zoneOverrides,
								updatedAt: now,
								updatedBy: userId,
							}),
						}),
				),
			)
			const changed = Arr.filter(
				zoneRows,
				(row) => isZoneWatched(previous, row.zoneId) !== isZoneWatched(next, row.zoneId),
			)
			const paused = Arr.filter(changed, (row) => !isZoneWatched(next, row.zoneId))
			const resumed = Arr.filter(changed, (row) => isZoneWatched(next, row.zoneId))
			yield* updateRows(
				Arr.map(paused, (row) => row.id),
				{ enabled: false, updatedAt: now },
			)
			yield* updateRows(
				Arr.map(
					Arr.filter(resumed, (row) => !cloudflareDatasetUnavailable(row.settingsJson)),
					(row) => row.id,
				),
				{ enabled: true, updatedAt: now },
			)
			// A resumed zone may have left Cloudflare while paused; rediscover before polling it.
			if (resumed.length > 0) {
				yield* updateRows(
					Arr.map(
						Arr.filter(
							accountRows,
							(row) => row.dataset === WORKERS_DATASET && row.zoneId === "",
						),
						(row) => row.id,
					),
					{ discoveredAt: null, updatedAt: now },
				)
			}
			yield* Effect.annotateCurrentSpan({
				"maple.cloudflare.rows_paused": paused.length,
				"maple.cloudflare.rows_resumed": resumed.length,
			})
		})

		const setFeatures = Effect.fn("CloudflareAnalyticsService.setFeatures")(function* (
			orgId: OrgId,
			userId: UserId,
			update: CloudflareFeatureSettingsRequest,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			if (!(yield* oauth.getStatus(orgId)).connected) {
				return yield* new IntegrationsNotConnectedError({ message: "Cloudflare is not connected" })
			}
			// Only the switches sent: a concurrent save of another one keeps its value.
			const set = {
				...(update.httpTrafficEnabled !== undefined && {
					httpTrafficEnabled: update.httpTrafficEnabled,
				}),
				...(update.firewallEnabled !== undefined && { firewallEnabled: update.firewallEnabled }),
				...(update.dnsEnabled !== undefined && { dnsEnabled: update.dnsEnabled }),
				...(update.workersEnabled !== undefined && { workersEnabled: update.workersEnabled }),
				...(update.queuesEnabled !== undefined && { queuesEnabled: update.queuesEnabled }),
				...(update.durableObjectsEnabled !== undefined && {
					durableObjectsEnabled: update.durableObjectsEnabled,
				}),
			}
			const current = yield* loadFeatures(orgId)
			if (Rec.isEmptyRecord<string, unknown>(set)) return current
			const now = yield* Clock.currentTimeMillis
			// A feature turned back on starts from now: neither its head nor its backfill reads the off window.
			const horizon = floorToBucket(now - SAFETY_LAG_MS)
			const backfillDone = floorToBucket(now - SAFETY_LAG_MS - BACKFILL_MS)
			const { next, resumed } = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const rows = yield* db.run(
							PG.insertInto(CloudflareFeatureSettings)
								.values({
									orgId,
									...ALL_CLOUDFLARE_FEATURES,
									...set,
									createdAt: now,
									updatedAt: now,
									updatedBy: userId,
								})
								.onConflictDoUpdate({
									target: ["orgId"],
									set: () => ({ ...set, updatedAt: now, updatedBy: userId }),
								})
								.returning(),
						)
						const stored = rows[0]
						const next =
							stored === undefined
								? new CloudflareFeatureSwitches({ ...current, ...set })
								: featureSwitchesOf(stored)
						const stillOff = disabledDatasets(next)
						const resumed = Arr.filter(
							[...disabledDatasets(current)],
							(dataset) => !stillOff.has(dataset),
						)
						const [firstResumed, ...restResumed] = resumed
						if (firstResumed === undefined) return { next, resumed }
						yield* db.run(
							PG.update(CloudflareAnalyticsState)
								.set({ watermarkAt: horizon, updatedAt: now })
								.where(($) => [
									$.orgId.eq(orgId),
									$.dataset.in_(firstResumed, ...restResumed),
									PG.or($.watermarkAt.isNull(), $.watermarkAt.lt(horizon)),
								]),
						)
						yield* db.run(
							PG.update(CloudflareAnalyticsState)
								.set({ backfillAt: backfillDone, updatedAt: now })
								.where(($) => [
									$.orgId.eq(orgId),
									$.dataset.in_(firstResumed, ...restResumed),
									$.backfillAt.isNull(),
								]),
						)
						return { next, resumed }
					}),
				),
			)
			yield* Effect.annotateCurrentSpan("maple.cloudflare.resumed_datasets", resumed.length)
			return next
		})

		const findHttpZone = Effect.fn("CloudflareAnalyticsService.findHttpZone")(function* (
			orgId: OrgId,
			zoneName: string,
		) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(CloudflareAnalyticsState)
						.select("zoneId", "accountId")
						.where(($) => [
							$.orgId.eq(orgId),
							$.dataset.eq(HTTP_DATASET),
							$.zoneName.eq(zoneName),
							// A zone that moved between accounts (or belongs to one the grant no
							// longer covers) leaves a disabled row behind; it names the wrong account.
							$.enabled.eq(true),
							// "" is a pre-multi-account orphan and names no account.
							$.accountId.neq(""),
						])
						.orderBy(($) => [[$.updatedAt, "desc"]])
						.limit(1),
				),
			)
			return rows[0] ?? null
		})

		return {
			pollAllOrgs,
			pollOrg,
			getStatus,
			getIntegrationStatus,
			getUsage,
			listHyperdriveConfigs: listHyperdriveConfigsForOrg,
			resetOrgState,
			setZoneSettings,
			setFeatures,
			findHttpZone,
		} satisfies CloudflareAnalyticsServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				OrgClickHouseSettingsService.layer,
				WarehouseQueryService.layer,
				CloudflareOAuthService.layer,
				OrgIngestKeysService.layer,
			),
		),
	)
}
