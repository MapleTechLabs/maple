// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The integrations hub's messages, and its one write: Try again on the failed status reads. */
import { DataSourceKind } from "@maple/domain/data-sources"
import { Command, UiSchema } from "@effect/ui"
import { Array as Arr, Effect, Schema } from "effect"
import { HubFilter } from "../../../page/integrations/catalog"
import { StatusName } from "../../../page/integrations/message"
import {
	AwsStatus,
	ChatConnectors,
	CloudflareStatus,
	DataSources,
	FleetStatus,
	GcpStatus,
	GithubStatus,
	LinearStatus,
	PlanetscaleDatabases,
	PlanetscaleStatus,
	RailwayStatus,
	ScrapeTargets,
	SearchConsoleStatus,
	SupabaseStatus,
	VercelStatus,
} from "../../queries/integrations"

export const IntegrationsHubMessage = UiSchema.TaggedEnum({
	/** A filter chip above the hub's list. */
	SelectedFilter: { filter: HubFilter },
	/** A catalog row or card. */
	ClickedIntegration: { integration: Schema.String },
	/** A connected data integration's row: its sources, where a failing one heads the list. */
	ClickedConnectedSources: { query: Schema.String },
	/** A data source row, or a "Query in place" card (Settings > Data sources). */
	ClickedDataSource: { source: Schema.NullOr(Schema.String), connect: Schema.NullOr(DataSourceKind) },
	/** A settings rail tab. */
	ClickedSettingsTab: { tab: Schema.String },
	/** The hub's one Try again: re-reads every status that failed. */
	ClickedRetryFailedStatuses: {},
	ClosedRailSheet: {},
})
export type IntegrationsHubMessage = typeof IntegrationsHubMessage.Type

/** Each status slot's query. */
export const STATUS_QUERY = {
	cloudflare: CloudflareStatus,
	railway: RailwayStatus,
	vercel: VercelStatus,
	planetscale: PlanetscaleStatus,
	planetscaleDatabases: PlanetscaleDatabases,
	gcp: GcpStatus,
	aws: AwsStatus,
	supabase: SupabaseStatus,
	linear: LinearStatus,
	github: GithubStatus,
	searchConsole: SearchConsoleStatus,
	fleet: FleetStatus,
	chat: ChatConnectors,
	scrapeTargets: ScrapeTargets,
	dataSources: DataSources,
} as const satisfies { readonly [K in StatusName]: unknown }

/** Try again: the status reads that failed, read again. */
export class RetryStatuses extends Command.Service<RetryStatuses>()("integrations/RetryStatuses", {
	args: { names: Schema.Array(StatusName) },
	invalidates: ({ names }) => Arr.map(names, (name) => STATUS_QUERY[name]),
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
