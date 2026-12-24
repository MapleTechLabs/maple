import { WarehouseConfigError, WarehouseSchemaDriftError } from "@maple/domain/http"
import { Array as Arr, Schema, String as Str, Option } from "effect"
import { isMissingWarehouseColumn, isMissingWarehouseTable } from "@maple/query-engine"

export { isMissingLogFidelityColumns, isMissingSpanFidelityColumns } from "@maple/query-engine"
import * as Datasources from "@maple/domain/tinybird/datasources"

const isConfigError = Schema.is(WarehouseConfigError)
const isSchemaDrift = Schema.is(WarehouseSchemaDriftError)

/** Schema drift whose message names one of `columns`, so every other drift still surfaces. */
const namesDriftedColumn =
	(columns: RegExp) =>
	(error: unknown): boolean =>
		isSchemaDrift(error) && columns.test(error.message)

/**
 * Detect "this table is missing on the org's cluster" so a caller can read a
 * raw-source equivalent (or degrade) instead of 502ing.
 *
 * Rollup and newer tables (`product_events` since migration 0016, the
 * `service_operations_*` rollups) ship in `requiredForIngest: false`
 * migrations, which reach a BYO-ClickHouse cluster only when an org admin
 * clicks Apply schema: nothing reconciles that, so the window where an org
 * lacks one is unbounded, per-org, and invisible from here. The only correct
 * response is to notice at query time, with `isMissingWarehouseTable`.
 */

const MISSING_TABLE_NAME =
	/Resource '([^']+)' not found|Unknown table expression identifier '([^']+)'|Table (\S+) does not exist/i

/**
 * The table a `WarehouseConfigError` says is missing, when it says so; undefined for every other
 * error. A table that is not deployed yet (deploy ordering, an unapplied BYO schema) clears later.
 */
export const missingWarehouseTable = (error: unknown): string | undefined => {
	if (!isConfigError(error)) return undefined
	const match = MISSING_TABLE_NAME.exec(error.message)
	const name = match?.[1] ?? match?.[2] ?? match?.[3]
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(name), (name) => Arr.lastNonEmpty(Str.split(".")(name))),
	)
}

/**
 * Only page-view queries may degrade on this one: raw `session_events` holds
 * the same browser rows. Funnels have no raw counterpart (server and mobile
 * rows exist only in `product_events`) and must surface the error.
 */
export const isMissingProductEvents = isMissingWarehouseTable(Datasources.productEvents)

/** `ai_crawler_requests` ships in a later migration; only its absence may drop the crawler stats. */
export const isMissingAiCrawlerRequests = isMissingWarehouseTable(Datasources.aiCrawlerRequests)

/** `ci_runs` / `ci_jobs` ship in migration 0047; the CI reads have no raw fallback. */
export const isMissingCiTables = isMissingWarehouseTable(Datasources.ciRuns, Datasources.ciJobs)

/** `aws_metrics_hourly` ships in migration 0066; the AWS infra reads then take raw points only. */
export const isMissingAwsMetricsHourly = isMissingWarehouseTable(Datasources.awsMetricsHourly)

/** `gcp_metrics_hourly` ships in migration 0090; the Google Cloud infra reads then take raw points only. */
export const isMissingGcpMetricsHourly = isMissingWarehouseTable(Datasources.gcpMetricsHourly)

/** `infra_metrics_hourly` ships in migration 0078; the infra pages then read raw points only. */
export const isMissingInfraMetricsHourly = isMissingWarehouseTable(Datasources.infraMetricsHourly)

/** `metric_resources` ships in migration 0084; `target_info` then reads raw metric points only. */
export const isMissingMetricResources = isMissingWarehouseTable(Datasources.metricResources)

export const isMissingServiceOperationsRollup = isMissingWarehouseTable(
	Datasources.serviceOperationsMinutely,
	Datasources.serviceOperationsHourly,
)

/**
 * The operations rollups predate migration 0023's span-kind counters: drift that reports one of them
 * missing. ClickHouse echoes the query, which names both, so only the reported identifier counts.
 */
const isMissingServiceOperationsKindCounts = namesDriftedColumn(
	/(?:identifier|Missing columns:|[Nn]o (?:such )?column)\s+[`'"]?(?:ServerSpanCount|ClassifiedSpanCount)\b/,
)

/** The anomaly golden signals cannot read requests: an operations rollup or its span-kind counters are missing. */
export const isMissingRequestRollup = (error: unknown): boolean =>
	isMissingServiceOperationsRollup(error) || isMissingServiceOperationsKindCounts(error)

/** `service_overview_minutely` ships with `requiredForIngest: false`; the anomaly detector's current window then reads hourly rows. */
export const isMissingServiceOverviewMinutely = isMissingWarehouseTable(Datasources.serviceOverviewMinutely)

/** `service_map_db_edges_minutely` ships in migration 0049; the map's DB edges then read raw traces. */
export const isMissingServiceMapDbEdgesMinutely = isMissingWarehouseTable(
	Datasources.serviceMapDbEdgesMinutely,
)

/** `service_endpoint_details_hourly` ships in migration 0048; the endpoint detail reads degrade to empty. */
export const isMissingServiceEndpointDetails = isMissingWarehouseTable(
	Datasources.serviceEndpointDetailsHourly,
)

/** `user_activity_hourly` (migration 0056) is missing; the users pages degrade. */
export const isMissingUserActivityHourly = isMissingWarehouseTable(Datasources.userActivityHourly)

/** `person_properties` (migration 0071) is missing; a user profile then shows its session traits only. */
export const isMissingPersonProperties = isMissingWarehouseTable(Datasources.personProperties)

/** `user_activity_daily` (migration 0070) is missing; the activity calendar has no days to show. */
export const isMissingUserActivityDaily = isMissingWarehouseTable(Datasources.userActivityDaily)

/** `user_active_days` (migration 0079) is missing; the Users page's analytics have nothing to count. */
export const isMissingUserActiveDays = isMissingWarehouseTable(Datasources.userActiveDays)

/** `span_links` (migration 0082) is missing; nothing can say which spans link to a trace. */
export const isMissingSpanLinks = isMissingWarehouseTable(Datasources.spanLinks)

/** `ai_evaluations` (migration 0072) is missing; evaluation reads degrade to no scores. */
export const isMissingAiEvaluations = isMissingWarehouseTable(Datasources.aiEvaluations)

/** `profiles` ships in migration 0067; a cluster without it has no profiles to show. */
export const isMissingProfiles = isMissingWarehouseTable(Datasources.profiles)

const MIGRATION_0048_COLUMNS =
	/\b(?:HttpClassifiedSpanCount|HttpStatusCount|Http4xxCount|Http5xxCount|RequestBodyBytes|RequestBodyCount)\b/

/**
 * The operations rollups exist but predate migration 0048's HTTP columns: a Maple-authored
 * query naming one of them is classified as schema drift. The service API reads fall back to
 * raw traces then, exactly as for a missing rollup.
 */
export const isMissingServiceApiColumns = namesDriftedColumn(MIGRATION_0048_COLUMNS)

/** `user_activity_hourly` predates its request channel counts (migration 0058): schema drift naming
 * one of them. The directory then lists users without channels. */
export const isMissingUserActivityChannels = namesDriftedColumn(
	/\b(?:ClassifiedRequestCount|WebRequestCount|MobileRequestCount)\b/,
)

/** `user_activity_hourly` predates its `UserName` / `UserEmail` states (migration 0065): schema drift
 * naming one of them. The users pages then name users from replays and MCP spans only. */
export const isMissingUserActivityIdentity = namesDriftedColumn(/\bUser(?:Name|Email)(?:At)?\b/)

/** `error_events.UserId` (migration 0057) is missing: schema drift naming `UserId` only, so every
 * other drift still surfaces. User issues and affected users then answer unattributed. */
export const isMissingErrorEventsUserId = namesDriftedColumn(/\bUserId\b/)

/** `service_platforms_hourly` predates its service-identity columns (migration 0074): schema drift
 * quoting one of them (the message also echoes the query). The map then draws platforms without identities. */
export const isMissingServiceIdentityColumns = namesDriftedColumn(
	/[`'](?:service_platforms_hourly\.)?(?:ScopeNames|TelemetrySdkName|TelemetrySdkLanguage|OsName|ClassifiedSpanCount|ServerSpanCount|ConsumerSpanCount|RootSpanCount)[`']/,
)

/** `session_replay_events` predates `RetentionDays` (migration 0075): schema drift naming it. Replay
 * chunks then read the column default, which is what an unstamped row holds. */
export const isMissingReplayRetentionDays = namesDriftedColumn(/\bRetentionDays\b/)

/** `service_usage` predates its profile columns (migration 0068): schema drift naming one of them.
 * The billing chart then reads no profile usage. */
export const isMissingServiceUsageProfiles = namesDriftedColumn(/\bProfile(?:RowCount|SizeBytes)\b/)

/** `metric_catalog` predates `Temporalities` (migration 0084): schema drift naming it. A catalog
 * read that asks for temporalities then reads none, as for an hour written before the column. */
export const isMissingMetricCatalogTemporalities = isMissingWarehouseColumn("Temporalities")

/** `ai_trace_index` predates `Provider` and `Operation` (migration 0086): schema drift naming one.
 * The Agent Sessions facets then count without the two, as for a row written before the columns. */
export const isMissingAiProviderOperationColumns = isMissingWarehouseColumn("Provider", "Operation")
