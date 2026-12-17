import * as Policy from "@maple/domain/policy"
import {
	BillingCustomer,
	CloudflareIntegrationStatus,
	FleetIntegrationStatus,
	GithubIntegrationStatus,
	LinearIntegrationStatus,
	RailwayIntegrationStatus,
	VercelIntegrationStatus,
	SearchConsoleIntegrationStatus,
	SupabaseIntegrationStatus,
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
import { Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { IntegrationsSearch } from "../../../route/search"
import { HubFilter } from "./catalog"

const keyed = <A, AI>(schema: Schema.Codec<A, AI>) => KeyedSchema(schema, LoadFailure)

/** The status reads the hub and the headers share. */
export const Statuses = Schema.Struct({
	cloudflare: keyed(CloudflareIntegrationStatus),
	railway: keyed(RailwayIntegrationStatus),
	vercel: keyed(VercelIntegrationStatus),
	planetscale: keyed(V2PlanetScaleIntegration),
	planetscaleDatabases: keyed(V2PlanetScaleDatabaseList),
	gcp: keyed(V2GcpIntegration),
	aws: keyed(V2AwsIntegration),
	supabase: keyed(SupabaseIntegrationStatus),
	linear: keyed(LinearIntegrationStatus),
	github: keyed(GithubIntegrationStatus),
	searchConsole: keyed(SearchConsoleIntegrationStatus),
	fleet: keyed(FleetIntegrationStatus),
	chat: keyed(V2ChatConnectorList),
	scrapeTargets: keyed(Schema.Array(V2ScrapeTarget)),
	/** The org's data sources, read only while the `dataSources` flag is on. */
	dataSources: keyed(Schema.Array(V2DataSource)),
})

export type Statuses = typeof Statuses.Type

export const Model = Schema.Struct({
	search: IntegrationsSearch,
	/** The clock at entry, for the relative "synced 5m ago" labels. */
	nowMs: Schema.Number,
	statuses: Statuses,
	/** The billing customer: the settings nav's Data platform gate under Clerk. */
	customer: keyed(BillingCustomer),
	/** The session's grants (empty until it loads under Clerk). */
	grants: Schema.Array(Policy.PermissionName),
	/** The org's `dataSources` rollout flag, read with the session (the settings rail's tab). */
	hasDataSources: Schema.Boolean,
	filter: HubFilter,
})

export type Model = typeof Model.Type
