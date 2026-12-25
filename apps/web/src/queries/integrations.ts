/**
 * The integrations hub's reads as queries keyed by org: one per provider status (the reads the
 * Foldkit hub keeps in `Statuses`), the clock, the billing customer and the `dataSources` flag.
 */
import { organizationFlagsOf } from "@/platform/clerk"
import {
	BillingCustomer,
	CloudflareIntegrationStatus,
	FleetIntegrationStatus,
	GithubIntegrationStatus,
	LinearIntegrationStatus,
	RailwayIntegrationStatus,
	SearchConsoleAvailableSitesResponse,
	SearchConsoleIntegrationStatus,
	SupabaseIntegrationStatus,
	VercelIntegrationStatus,
} from "@maple/domain/http"
import {
	V2AwsIntegration,
	V2ChatConnectorList,
	V2DataSource,
	V2GcpIntegration,
	V2PlanetScaleDatabaseList,
	V2PlanetScaleIntegration,
	V2ScrapeTarget,
} from "@maple/domain/http/v2"
import { Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Ref, Schema } from "effect"
import { BillingCustomerCache } from "../data/billing-customer"
import { AWS_STATUS_READ } from "../pages/infra-integrations/model/aws/integration/aws"
import { CLOUDFLARE_STATUS_READ } from "../pages/infra-integrations/model/cloudflare/integration/cloudflare"
import { GCP_STATUS_READ } from "../pages/infra-integrations/model/gcp/integration/gcp"
import { PLANETSCALE_STATUS_READ } from "../pages/infra-integrations/model/planetscale/integration/planetscale"
import { RAILWAY_SUMMARY } from "../pages/infra-integrations/model/railway/integration/railway-provider"
import { loadSupabaseProjects } from "../pages/infra-integrations/model/supabase/data"
import { SUPABASE_SUMMARY } from "../pages/infra-integrations/model/supabase/integration/supabase-provider"
import { SupabaseProjectRow } from "../pages/infra-integrations/model/supabase/model"
import { VERCEL_STATUS_READ } from "../pages/infra-integrations/model/vercel/integration/vercel"
import { CHAT_STATUS_READ } from "../pages/integrations/model/chat"
import { FLEET_STATUS_READ } from "../pages/integrations/model/fleet/fleet"
import { GITHUB_STATUS_READ } from "../pages/integrations/model/github"
import { LINEAR_STATUS_READ } from "../pages/integrations/model/linear-provider"
import { SCRAPE_TARGETS_STATUS_READ } from "../pages/integrations/model/prometheus"
import { SEARCH_CONSOLE_STATUS_READ } from "../pages/integrations/model/search-console"
import { MapleApiV2Client, MapleInternalApiClient } from "../platform/api-clients"
import { readAllPages } from "../platform/read-all-pages"
import type { Resources } from "../platform/resources"

/** Every integration status query; a connect, disconnect or settings write invalidates it. */
export const IntegrationStatusTag = Query.Tag("integration-status")

type OrgArgs = { readonly orgId: string }

/**
 * A status read as a query's fetcher: its first fetch may join the shared answer the sidebar holds,
 * every later one (invalidated, retried) asks again, as the Foldkit hub's `Load` and re-reads did.
 */
const statusFetcher = <A, E>(read: (refresh: boolean) => Effect.Effect<A, E, Resources>) =>
	Effect.gen(function* () {
		const context = yield* Effect.context<Resources>()
		const fetched = yield* Ref.make(false)
		return (_args: OrgArgs) =>
			Effect.flatMap(Ref.getAndSet(fetched, true), read).pipe(
				Effect.mapError(toLoadFailure),
				Effect.provideContext(context),
			)
	})

const STATUS = { args: { orgId: Schema.String }, error: LoadFailure, staleTime: "1 minute" } as const
/** A connection status: saved across reloads (`queries/persistence.ts`), so the page draws it at once. */
const PERSISTED_STATUS = { ...STATUS, persist: true } as const

export class CloudflareStatus extends Query.Service<CloudflareStatus>()(
	"maple/IntegrationsCloudflareStatus",
	{
		...PERSISTED_STATUS,
		success: CloudflareIntegrationStatus,
		tags: [IntegrationStatusTag],
	},
) {
	static readonly layer = this.toLayer(statusFetcher(CLOUDFLARE_STATUS_READ.read))
}

export class RailwayStatus extends Query.Service<RailwayStatus>()("maple/IntegrationsRailwayStatus", {
	...PERSISTED_STATUS,
	success: RailwayIntegrationStatus,
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(statusFetcher(RAILWAY_SUMMARY.statusRead.read))
}

export class VercelStatus extends Query.Service<VercelStatus>()("maple/IntegrationsVercelStatus", {
	...PERSISTED_STATUS,
	success: VercelIntegrationStatus,
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(statusFetcher(VERCEL_STATUS_READ.read))
}

export class PlanetscaleStatus extends Query.Service<PlanetscaleStatus>()(
	"maple/IntegrationsPlanetscaleStatus",
	{ ...PERSISTED_STATUS, success: V2PlanetScaleIntegration, tags: [IntegrationStatusTag] },
) {
	static readonly layer = this.toLayer(statusFetcher(PLANETSCALE_STATUS_READ.read))
}

/** The poller's inventory of PlanetScale databases. */
export class PlanetscaleDatabases extends Query.Service<PlanetscaleDatabases>()(
	"maple/IntegrationsPlanetscaleDatabases",
	{ ...STATUS, success: V2PlanetScaleDatabaseList, tags: [IntegrationStatusTag] },
) {
	static readonly layer = this.toLayer(
		statusFetcher(() =>
			Effect.flatMap(MapleApiV2Client, (client) => client.planetscaleIntegration.databases()),
		),
	)
}

export class GcpStatus extends Query.Service<GcpStatus>()("maple/IntegrationsGcpStatus", {
	...PERSISTED_STATUS,
	success: V2GcpIntegration,
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(statusFetcher(GCP_STATUS_READ.read))
}

export class AwsStatus extends Query.Service<AwsStatus>()("maple/IntegrationsAwsStatus", {
	...PERSISTED_STATUS,
	success: V2AwsIntegration,
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(statusFetcher(AWS_STATUS_READ.read))
}

export class SupabaseStatus extends Query.Service<SupabaseStatus>()("maple/IntegrationsSupabaseStatus", {
	...PERSISTED_STATUS,
	success: SupabaseIntegrationStatus,
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(statusFetcher(SUPABASE_SUMMARY.statusRead.read))
}

export class LinearStatus extends Query.Service<LinearStatus>()("maple/IntegrationsLinearStatus", {
	...PERSISTED_STATUS,
	success: LinearIntegrationStatus,
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(statusFetcher(LINEAR_STATUS_READ.read))
}

export class GithubStatus extends Query.Service<GithubStatus>()("maple/IntegrationsGithubStatus", {
	...PERSISTED_STATUS,
	success: GithubIntegrationStatus,
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(statusFetcher(GITHUB_STATUS_READ.read))
}

export class SearchConsoleStatus extends Query.Service<SearchConsoleStatus>()(
	"maple/IntegrationsSearchConsoleStatus",
	{ ...PERSISTED_STATUS, success: SearchConsoleIntegrationStatus, tags: [IntegrationStatusTag] },
) {
	static readonly layer = this.toLayer(statusFetcher(SEARCH_CONSOLE_STATUS_READ.read))
}

export class FleetStatus extends Query.Service<FleetStatus>()("maple/IntegrationsFleetStatus", {
	...PERSISTED_STATUS,
	success: FleetIntegrationStatus,
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(statusFetcher(FLEET_STATUS_READ.read))
}

export class ChatConnectors extends Query.Service<ChatConnectors>()("maple/IntegrationsChatConnectors", {
	...STATUS,
	success: V2ChatConnectorList,
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(statusFetcher(CHAT_STATUS_READ.read))
}

export class ScrapeTargets extends Query.Service<ScrapeTargets>()("maple/IntegrationsScrapeTargets", {
	...STATUS,
	success: Schema.Array(V2ScrapeTarget),
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(statusFetcher(SCRAPE_TARGETS_STATUS_READ.read))
}

/** The org's data sources, every page, read only while the `dataSources` flag is on. */
export class DataSources extends Query.Service<DataSources>()("maple/IntegrationsDataSources", {
	...STATUS,
	success: Schema.Array(V2DataSource),
	tags: [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(
		statusFetcher(() =>
			Effect.flatMap(MapleApiV2Client, (client) =>
				readAllPages((cursor) => client.dataSources.list({ query: { limit: 100, cursor } })),
			),
		),
	)
}

/**
 * The Google account's Search Console properties, live from Google: read only on its card, for a
 * manager on a live grant. Keyed by the grant and the page's connect count, so another account's
 * list is never shown and a reconnect as the same account reads it again.
 */
export class SearchConsoleSites extends Query.Service<SearchConsoleSites>()(
	"maple/IntegrationsSearchConsoleSites",
	{
		args: { orgId: Schema.String, grant: Schema.String, connects: Schema.Number },
		success: SearchConsoleAvailableSitesResponse,
		error: LoadFailure,
		staleTime: "1 minute",
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return () => Effect.mapError(client.integrations.searchConsoleSites(), toLoadFailure)
		}),
	)
}

/**
 * The last hour's Supabase metrics rows, for each project's health and "Last data" on its card:
 * keyed by the window, so the card's minute clock moves it on. Shown only for a connected org.
 */
export class SupabaseMetrics extends Query.Service<SupabaseMetrics>()("maple/IntegrationsSupabaseMetrics", {
	args: { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String },
	success: Schema.Array(SupabaseProjectRow),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		Effect.flatMap(loadSupabaseProjects({ startTime, endTime }), Effect.fromResult),
	)
}

/** The clock the hub's relative times read at: once per visit. */
export class ReadIntegrationsClock extends Query.Service<ReadIntegrationsClock>()(
	"maple/ReadIntegrationsClock",
	{ args: { orgId: Schema.String }, success: Schema.Number, staleTime: "Infinity" },
) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}

/** The billing customer: the settings rail's Data platform row needs the BYOC add-on. */
export class IntegrationsCustomer extends Query.Service<IntegrationsCustomer>()(
	"maple/IntegrationsCustomer",
	{ args: { orgId: Schema.String }, success: BillingCustomer, error: LoadFailure, staleTime: "5 minutes" },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const cache = yield* BillingCustomerCache
			return ({ orgId }: OrgArgs) => Effect.mapError(cache.get({ orgId }), toLoadFailure)
		}),
	)
}

/** The org's `dataSources` rollout flag, read from the session's organization. */
export class ReadDataSourcesFlag extends Query.Service<ReadDataSourcesFlag>()("maple/ReadDataSourcesFlag", {
	args: { orgId: Schema.String },
	success: Schema.Boolean,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(() =>
		Effect.sync(() => organizationFlagsOf(window.Clerk?.organization?.publicMetadata).dataSources),
	)
}

/** The org's `migrations` rollout flag, for the settings rail beside the hub. */
export class ReadMigrationsFlag extends Query.Service<ReadMigrationsFlag>()("maple/ReadMigrationsFlag", {
	args: { orgId: Schema.String },
	success: Schema.Boolean,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(() =>
		Effect.sync(() => organizationFlagsOf(window.Clerk?.organization?.publicMetadata).migrations),
	)
}

/** Every layer the hub's queries need. */
export const integrationQueryLayers = [
	CloudflareStatus.layer,
	RailwayStatus.layer,
	VercelStatus.layer,
	PlanetscaleStatus.layer,
	PlanetscaleDatabases.layer,
	GcpStatus.layer,
	AwsStatus.layer,
	SupabaseStatus.layer,
	LinearStatus.layer,
	GithubStatus.layer,
	SearchConsoleStatus.layer,
	FleetStatus.layer,
	ChatConnectors.layer,
	ScrapeTargets.layer,
	DataSources.layer,
	ReadIntegrationsClock.layer,
	IntegrationsCustomer.layer,
	ReadDataSourcesFlag.layer,
	ReadMigrationsFlag.layer,
] as const
