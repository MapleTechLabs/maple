// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The integrations hub's messages, and its one write: Try again on the failed status reads. */
import { DataSourceKind } from "@maple/domain/data-sources"
import { GithubInstallationSelection } from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { Array as Arr, Effect, Schema } from "effect"
import { HubFilter } from "../../../page/integrations/catalog"
import { StatusName } from "../../../page/integrations/message"
import { ConnectProvider } from "../../../page/integrations/connect"
import { OAuthReturnOutcome } from "../../../page/integrations/oauth-return"
import { LoadFailure } from "@maple/views/data/load-failure"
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
	// The detail view (`?integration=`): the OAuth connect flow, the shared disconnect and the card's asks.
	/** The header or card Connect: a new popup attempt for the page's provider. */
	ClickedConnect: {},
	SucceededStartConnect: { attempt: Schema.Number },
	FailedStartConnect: { attempt: Schema.Number, title: Schema.String, description: Schema.String },
	/** The authorize URL arrived but the popup was gone and could not be reopened. */
	BlockedConnectPopup: { attempt: Schema.Number },
	/** Every 3 s while a polling provider's popup is out. */
	PolledConnect: { attempt: Schema.Number },
	ClosedConnectPopup: { attempt: Schema.Number },
	EndedConnectGrace: { attempt: Schema.Number },
	/** The callback page's `postMessage` (`maple:integration:<provider>`). */
	ReceivedConnectMessage: {
		provider: ConnectProvider,
		status: Schema.String,
		message: Schema.NullOr(Schema.String),
		/** The accounts a GitHub authorization found, for the picker. */
		github: Schema.optionalKey(GithubInstallationSelection),
	},
	/** Another tab finished a return whose popup lost its opener. */
	ReceivedConnectRelay: {
		provider: ConnectProvider,
		status: Schema.String,
		message: Schema.String,
		github: Schema.optionalKey(GithubInstallationSelection),
	},
	/**
	 * Opens the GitHub App install page, not authorization: the picker's "Install on another GitHub
	 * account".
	 */
	ClickedOpenGithubInstallPage: {},
	/** A GitHub picker account's Connect, and its answer. */
	ClickedSelectInstallation: { installationId: Schema.String },
	CompletedSelectInstallation: {
		state: Schema.String,
		installationId: Schema.String,
		failure: Schema.NullOr(LoadFailure),
	},
	/** The provider return this page was opened with, finished (`null`: there was none). */
	CompletedOAuthReturn: { outcome: Schema.NullOr(OAuthReturnOutcome) },
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	CompletedDisconnect: { integration: Schema.String, failure: Schema.NullOr(LoadFailure) },
	/** A card's Try again on its status read. */
	ClickedRetryStatus: { name: StatusName },
	RequestedToast: {
		type: Schema.Literals(["success", "error", "warning"]),
		title: Schema.String,
		description: Schema.String,
	},
	/**
	 * The search as the page holds it, once at mount and on each change: a chat OAuth return's params
	 * (`?chat=` / `?chat_identity=`) toast, then go. `href` is empty without them.
	 */
	ReadChatCallback: { href: Schema.String },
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
