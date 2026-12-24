/**
 * `/integrations`: what the org has connected and the catalog of what it can add; with
 * `?integration=<id>`, that integration's header and card, its OAuth connect and disconnect.
 */
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { Schema, Stream } from "effect"
import { Subscription } from "effect/ui"
import { AppRoute, hrefOf } from "../../route"
import { IntegrationsSearch } from "../../route/search"
import { entryOfSearch, HubFilter, integrationOfSearch } from "./model/catalog"
import { settingsNavVisibility } from "./model/derive"
import type { HubState } from "./model/hub-rows"
import { chatCallbackOf } from "./model/chat-callback"
import { hrefOfSearch } from "./model/update"
import { visibleSections } from "../settings/page/nav"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { NavShell } from "../../kit/NavShell"
import type { PageRails } from "../../outbox"
import {
	AwsStatus,
	ChatConnectors,
	CloudflareStatus,
	DataSources,
	FleetStatus,
	GcpStatus,
	GithubStatus,
	integrationQueryLayers,
	IntegrationsCustomer,
	LinearStatus,
	PlanetscaleDatabases,
	PlanetscaleStatus,
	RailwayStatus,
	ReadDataSourcesFlag,
	ReadMigrationsFlag,
	ReadIntegrationsClock,
	ScrapeTargets,
	SearchConsoleStatus,
	SupabaseStatus,
	VercelStatus,
} from "../../queries/integrations"
import { ReadSessionGrants } from "../../queries/session-grants"
import { IntegrationsHubMessage as Msg, RetryStatuses } from "./hub-messages"
import { failedStatusNames, HubTitle, IntegrationCatalog, IntegrationsSummary } from "./HubView"
import { grantsOf, hasDataSourcesOf, keyedOf, statusesOf } from "./statuses"
import { AsyncResult } from "effect/reactivity"
import * as Flow from "./detail/connect-flow"
import { ConnectWindow } from "./detail/connect-window"
import {
	CompleteOAuthReturn,
	DisconnectIntegration,
	SelectGithubInstallation,
	TrackIntegration,
} from "./detail/detail-commands"
import {
	commandsOf,
	completeOAuthReturn,
	connectSubscriptions,
	DetailCard,
	DetailHeader,
} from "./detail/detail-page"
import { providerCardLayers } from "./detail/provider-cards"
import { cloudflareDisconnectKey } from "./providers/cloudflare-header"

export const IntegrationsHubProps = nativePageProps({ search: IntegrationsSearch })

type OrgProps = { readonly props: typeof IntegrationsHubProps.Type }
const org = ({ props }: OrgProps) => ({ orgId: props.context.orgId })

/** The settings rail as a filter rail, named like the Foldkit page's. */
const SETTINGS_RAIL: PageRails = { filters: { label: "Settings" }, right: false }

export const IntegrationsHubDef = Html.component({
	name: "IntegrationsHubPage",
	props: IntegrationsHubProps,
	model: Schema.Struct({
		filter: HubFilter,
		/** The first search read: a chat return the page loads with strips without a toast. */
		hasReadSearch: Schema.Boolean,
		...Flow.DetailState.fields,
	}),
	message: Msg,
	queries: {
		clock: { query: ReadIntegrationsClock, args: org },
		// Self-hosted mode has no session: every permission, and every rollout on.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? org({ props }) : undefined),
		},
		dataSourcesFlag: {
			query: ReadDataSourcesFlag,
			args: ({ props }) => (props.context.requiresSession ? org({ props }) : undefined),
		},
		migrationsFlag: {
			query: ReadMigrationsFlag,
			args: ({ props }) => (props.context.requiresSession ? org({ props }) : undefined),
		},
		customer: { query: IntegrationsCustomer, args: org },
		cloudflare: { query: CloudflareStatus, args: org },
		railway: { query: RailwayStatus, args: org },
		vercel: { query: VercelStatus, args: org },
		planetscale: { query: PlanetscaleStatus, args: org },
		planetscaleDatabases: { query: PlanetscaleDatabases, args: org },
		gcp: { query: GcpStatus, args: org },
		aws: { query: AwsStatus, args: org },
		supabase: { query: SupabaseStatus, args: org },
		linear: { query: LinearStatus, args: org },
		github: { query: GithubStatus, args: org },
		searchConsole: { query: SearchConsoleStatus, args: org },
		fleet: { query: FleetStatus, args: org },
		chat: { query: ChatConnectors, args: org },
		scrapeTargets: { query: ScrapeTargets, args: org },
		// Read only behind the org's `dataSources` flag.
		dataSources: {
			query: DataSources,
			args: ({ props, queries }) =>
				hasDataSourcesOf(props.context.requiresSession, queries.dataSourcesFlag)
					? org({ props })
					: undefined,
		},
	},
})

type Queries = Parameters<Parameters<typeof IntegrationsHubDef.view>[0]>[0]["queries"]
type Props = typeof IntegrationsHubProps.Type

/** The hub's rows read from the queries as the Foldkit hub's Model held them. */
export const hubStateOf = (props: Props, queries: Queries): HubState => ({
	statuses: statusesOf(queries),
	nowMs: AsyncResult.isSuccess(queries.clock) ? queries.clock.value : 0,
	grants: grantsOf(props.context.requiresSession, queries.grants),
	hasDataSources: hasDataSourcesOf(props.context.requiresSession, queries.dataSourcesFlag),
})

/** Settings, Integrations, then the integration's name on its page, as the Foldkit page's trail. */
export const breadcrumbsOf = (integration: string | undefined) => {
	const entry = entryOfSearch(integration)
	return entry === null
		? [{ label: "Settings", href: "/settings" }, { label: "Integrations" }]
		: [
				{ label: "Settings", href: "/settings" },
				{ label: "Integrations", href: "/integrations" },
				{ label: entry.name },
			]
}

const navigate = (url: string) => Navigate.make({ url, isReplace: false })

/** The page's init, update and view; tests make it again over a seeded Model. */
export const integrationsHubImpl: Parameters<typeof IntegrationsHubDef.make>[0] = {
	init: ($) =>
		$.set({ filter: "all", hasReadSearch: false, ...Flow.initDetail() }).run(completeOAuthReturn),
	update: {
		SelectedFilter: ($, { filter }) => $.evolve({ filter }),
		ClickedIntegration: ($, { integration }) => $.run(navigate(hrefOfSearch({ integration }))),
		ClickedConnectedSources: ($, { query }) =>
			$.run(navigate(hrefOf(AppRoute.Sources({ search: { q: query } })))),
		ClickedDataSource: ($, { source, connect }) =>
			$.run(
				navigate(
					hrefOf(
						AppRoute.Settings({
							search: {
								tab: "data-sources",
								source: source ?? undefined,
								connect: connect ?? undefined,
							},
						}),
					),
				),
			),
		ClickedSettingsTab: ($, { tab }) => $.run(navigate(`/settings/${encodeURIComponent(tab)}`)),
		ClickedRetryFailedStatuses: ($) =>
			$.run(RetryStatuses.make({ names: failedStatusNames(hubStateOf($.props, $.queries)) })),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
		ClickedConnect: ($) => {
			const step = Flow.clickedConnect(
				$.model,
				integrationOfSearch($.props.search.integration),
				Policy.can(hubStateOf($.props, $.queries).grants, "integrations:manage"),
			)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		ClickedOpenGithubInstallPage: ($) => {
			const step = Flow.clickedConnect(
				$.model,
				integrationOfSearch($.props.search.integration),
				Policy.can(hubStateOf($.props, $.queries).grants, "integrations:manage"),
				"install",
			)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		ClickedSelectInstallation: ($, { installationId }) => {
			const step = Flow.clickedInstallation($.model, installationId)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		CompletedSelectInstallation: ($, { state, installationId, failure }) => {
			const step = Flow.completedInstallation($.model, state, installationId, failure)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		SucceededStartConnect: ($, { attempt }) => {
			const step = Flow.succeededStart($.model, attempt)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		FailedStartConnect: ($, { attempt, title, description }) => {
			const step = Flow.failedStart($.model, attempt, title, description)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		BlockedConnectPopup: ($, { attempt }) => {
			const step = Flow.blockedPopup($.model, attempt)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		PolledConnect: ($, { attempt }) => {
			const step = Flow.polled($.model, attempt)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		ClosedConnectPopup: ($, { attempt }) => {
			const step = Flow.closedPopup($.model, attempt)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		EndedConnectGrace: ($, { attempt }) => {
			const step = Flow.endedGrace($.model, attempt)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		ReceivedConnectMessage: ($, { provider, status, message, github }) => {
			const step = Flow.receivedCallback($.model, provider, status, message, github)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		ReceivedConnectRelay: ($, { provider, status, message, github }) => {
			const step = Flow.receivedRelay($.model, provider, status, message, github)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		CompletedOAuthReturn: ($, { outcome }) => {
			const step = Flow.completedOAuthReturn($.model, outcome)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		ClickedDisconnect: ($) => $.evolve(Flow.clickedDisconnect($.model).state),
		ClosedDisconnect: ($) => $.evolve(Flow.closedDisconnect($.model).state),
		ConfirmedDisconnect: ($) => {
			const integration = integrationOfSearch($.props.search.integration)
			const key =
				integration === "cloudflare"
					? cloudflareDisconnectKey(keyedOf($.queries.cloudflare))
					: integration
			const step = Flow.confirmedDisconnect($.model, key)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		CompletedDisconnect: ($, { integration, failure }) => {
			const step = Flow.completedDisconnect($.model, integration, failure)
			return $.evolve(step.state).run(...commandsOf(step.effects))
		},
		ClickedRetryStatus: ($, { name }) => $.run(RetryStatuses.make({ names: [name] })),
		RequestedToast: ($, toast) => $.run(ShowToast.make(toast)),
		// On entry (the callback's full-page load) only the strip runs; a later return toasts first.
		ReadChatCallback: ($) => {
			const callback = chatCallbackOf($.props.search)
			const read = $.evolve({ hasReadSearch: true })
			if (callback === null) return read
			const strip = Navigate.make({ url: hrefOfSearch(callback.next), isReplace: true })
			return $.model.hasReadSearch
				? read.run(
						ShowToast.make({ type: callback.type, title: callback.title, description: "" }),
						strip,
					)
				: read.run(strip)
		},
	},
	subscriptions: ($) => [
		reportRails(SETTINGS_RAIL),
		reportBreadcrumbs(breadcrumbsOf($.props.search.integration)),
		Subscription.make(
			"chat-callback",
			chatCallbackOf($.props.search) === null ? "" : hrefOfSearch($.props.search),
			(href) => Stream.make(Msg.ReadChatCallback({ href })),
		),
		...connectSubscriptions($.model, integrationOfSearch($.props.search.integration)),
	],
	view: (h, model) => {
		const { props, queries } = h
		const state = hubStateOf(props, queries)
		const visibility = settingsNavVisibility(
			{
				grants: state.grants,
				hasDataSources: state.hasDataSources,
				hasMigrations: AsyncResult.isSuccess(queries.migrationsFlag) && queries.migrationsFlag.value,
				customer: keyedOf(queries.customer),
			},
			props.context.requiresSession,
		)
		const filters = NavShell(h, visibleSections(visibility), "integrations", (tab) =>
			Msg.ClickedSettingsTab({ tab }),
		)
		const rails = railSheetsOf(props, Msg.ClosedRailSheet())
		const entry = entryOfSearch(props.search.integration)
		if (entry !== null) {
			const inputs = {
				entry,
				state: model,
				statuses: state.statuses,
				nowMs: state.nowMs,
				orgId: props.context.orgId,
				timeZone: props.context.timeZone,
				grants: state.grants,
			}
			return DashboardPage(
				h,
				{
					filtersLabel: "Settings",
					filters,
					titleContent: DetailHeader(h, inputs),
					width: "settings",
					gap: "md",
					rails,
				},
				[DetailCard(h, inputs)],
			)
		}
		return DashboardPage(
			h,
			{
				titleContent: HubTitle(h),
				filtersLabel: "Settings",
				filters,
				// An empty actions slot still draws the header's actions box, as the Foldkit hub's `h.empty` did.
				actions: IntegrationsSummary(h, state) ?? h.text(""),
				width: "settings",
				rails,
			},
			[IntegrationCatalog(h, state, model.filter)],
		)
	},
}

export const IntegrationsHubPageNoDeps = IntegrationsHubDef.make(integrationsHubImpl)

export const IntegrationsHubPage = IntegrationsHubPageNoDeps.pipe(
	Component.provide([
		...integrationQueryLayers,
		ReadSessionGrants.layer,
		RetryStatuses.layer,
		ConnectWindow.layer,
		DisconnectIntegration.layer,
		CompleteOAuthReturn.layer,
		TrackIntegration.layer,
		SelectGithubInstallation.layer,
		...providerCardLayers,
		...appRequestsLayer,
	]),
)
