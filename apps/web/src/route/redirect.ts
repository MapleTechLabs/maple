import type { OrganizationFeatureFlags } from "@maple/domain/organization-feature-flags"
import { Option, Predicate, Schema } from "effect"
import { AppRoute } from "./app-route"
import { hrefOf } from "./routers"
import { DATA_INTEGRATIONS } from "./data-integrations"
import {
	type AlertsHubSearch,
	type AlertsSearch,
	AlertsSection,
	type AlertsTab,
	type AnomaliesSearch,
	ErrorsSearch,
	SecurityFindingStatusTab,
	type SettingsSearch,
	SettingsTab,
} from "./search"

/** Where a route sends the browser instead of rendering, and whether it replaces history. */
export const Redirect = Schema.Struct({ url: Schema.String, isReplace: Schema.Boolean })
export type Redirect = typeof Redirect.Type

const VIEW_FOR_WORKFLOW_STATE = new Map<unknown, string>([
	["triage", "open"],
	["regressed", "open"],
	["todo", "open"],
	["in_progress", "open"],
	["in_review", "open"],
	["verifying", "closed"],
	["done", "closed"],
	["cancelled", "closed"],
	["wontfix", "closed"],
	["all", "all"],
])

const decodeErrorsSearch = Schema.decodeUnknownOption(ErrorsSearch)

/** Old issues-list links carry `workflowState` and `severity`; the hub defaults to Open and all severities. */
const errorsSearchOf = ({ search }: typeof AppRoute.ErrorIssues.Type): typeof ErrorsSearch.Type => {
	const view = VIEW_FOR_WORKFLOW_STATE.get(search.workflowState)
	return Option.getOrElse(
		decodeErrorsSearch({
			view: view === "open" ? undefined : view,
			severity: search.severity === "all" ? undefined : search.severity,
		}),
		() => ({}),
	)
}

const decodeServices = Schema.decodeUnknownOption(
	Schema.Union([Schema.NonEmptyString, Schema.Array(Schema.String)]),
)

/** The one service an old anomalies link named, under either spelling, or none. */
const anomalyServiceOf = (search: typeof AnomaliesSearch.Type): string | undefined => {
	const named = Option.match(decodeServices(search.services ?? search.service), {
		onNone: (): ReadonlyArray<string> => [],
		onSome: (value): ReadonlyArray<string> => (Predicate.isString(value) ? [value] : value),
	})
	return named.length === 1 ? named[0] : undefined
}

const anomaliesViewSearch = (search: typeof AnomaliesSearch.Type): typeof AlertsSearch.Type => {
	const serviceName = anomalyServiceOf(search)
	return {
		signal: "anomaly",
		...(serviceName === undefined ? undefined : { serviceName }),
		...(search.status === "resolved" || search.status === "all"
			? { anomalyStatus: search.status }
			: undefined),
	}
}

const decodeAlertsSection = Schema.decodeUnknownOption(AlertsSection)

/** The section an old `?tab=` named: "oncall" and "settings" were renamed, the rest is the Inbox. */
const legacyAlertsSection = (tab: string): AlertsTab =>
	tab === "oncall"
		? "on-call"
		: tab === "settings"
			? "routing"
			: Option.getOrElse(decodeAlertsSection(tab), (): "inbox" => "inbox")

/** `/alerts` for the Inbox, else `/alerts/<section>`, with the hub's filters. */
export const alertsSectionRoute = (
	section: AlertsTab,
	search: typeof AlertsHubSearch.Type,
): Extract<AppRoute, { readonly _tag: "Alerts" | "AlertsSection" }> =>
	section === "inbox" ? AppRoute.Alerts({ search }) : AppRoute.AlertsSection({ section, search })

/** Retired settings tabs and where each now lives. */
const LEGACY_SETTINGS_TABS = new Map<string, AppRoute>([
	["organization", AppRoute.Settings({ search: { tab: "general" } })],
	["api-keys", AppRoute.Settings({ search: { tab: "keys" } })],
	["developer", AppRoute.Settings({ search: { tab: "keys" } })],
	["ai-provider", AppRoute.Settings({ search: { tab: "ai" } })],
	["setup-audit", AppRoute.Settings({ search: { tab: "setup-health" } })],
	["escalations", AppRoute.Settings({ search: { tab: "automation" } })],
	["notifications", AppRoute.Account({ search: { tab: "email-preferences" } })],
	["connectors", AppRoute.Integrations({ search: {} })],
	["integrations", AppRoute.Integrations({ search: {} })],
])

const decodeSettingsTab = Schema.decodeUnknownOption(SettingsTab)

/** An old `/settings?tab=` link: a live tab moves to its path, a retired one to its new home. */
const legacySettingsRoute = (legacyTab: string, search: typeof SettingsSearch.Type): AppRoute =>
	Option.match(decodeSettingsTab(legacyTab), {
		onSome: (tab) => AppRoute.Settings({ search: { ...search, tab } }),
		onNone: () => LEGACY_SETTINGS_TABS.get(legacyTab) ?? AppRoute.Settings({ search }),
	})

const DATA_INTEGRATION_IDS: ReadonlySet<string> = new Set(DATA_INTEGRATIONS)

const redirect = (to: AppRoute, isReplace: boolean) =>
	Option.some(Redirect.make({ url: hrefOf(to), isReplace }))

/** Redirects of retired paths (connectors, developer, settings `?tab=`, infra, errors/issues, alerts status pages, anomalies, security) and moved integrations. */
export const routeRedirect = (route: AppRoute): Option.Option<Redirect> =>
	AppRoute.matchOrElse<Option.Option<Redirect>>(
		route,
		{
			Connectors: ({ search }) =>
				redirect(
					search.tab === "prometheus" || search.tab === "cloudflare"
						? AppRoute.SourcesNew({ search: { integration: search.tab } })
						: AppRoute.Integrations({ search: {} }),
					false,
				),
			/**
			 * Old links and OAuth returns to a data integration's page open its step under Sources.
			 * Hazel's app still links to the id its connector replaced.
			 */
			Integrations: ({ search }) =>
				search.integration !== undefined && DATA_INTEGRATION_IDS.has(search.integration)
					? redirect(AppRoute.SourcesNew({ search: { integration: search.integration } }), true)
					: search.integration === "hazel"
						? redirect(AppRoute.Integrations({ search: { integration: "chat-hazel" } }), true)
						: Option.none(),
			Developer: ({ search }) =>
				redirect(
					AppRoute.Settings({
						search: { tab: search.tab === "ingestion" ? "ingestion" : "keys" },
					}),
					true,
				),
			Settings: ({ search: { legacyTab, ...search } }) =>
				legacyTab === undefined
					? Option.none()
					: redirect(legacySettingsRoute(legacyTab, search), true),
			InfraDiscover: () => redirect(AppRoute.Infra({ search: {} }), true),
			InfraLegacyHost: ({ hostName }) => redirect(AppRoute.InfraHost({ hostName, search: {} }), true),
			AlertIncidentsIndex: () => redirect(AppRoute.Alerts({ search: {} }), true),
			/** A rule moved under Rules; old links (notifications, the apps) keep their tab and window. */
			AlertRuleLegacy: ({ ruleId, search }) => redirect(AppRoute.AlertRule({ ruleId, search }), true),
			/** The anomalies list is the Alerts Inbox's Anomalies view; one service and the status carry over. */
			Anomalies: ({ search }) =>
				redirect(AppRoute.Alerts({ search: anomaliesViewSearch(search) }), true),
			/** A legacy `?tab=` opens its section's own path; status pages left the hub for the sidebar. */
			Alerts: ({ search: { tab, ...search } }) =>
				tab === undefined
					? Option.none()
					: tab === "status-pages"
						? redirect(AppRoute.StatusPages(), true)
						: redirect(alertsSectionRoute(legacyAlertsSection(tab), search), true),
			AlertsStatusPage: ({ pageId, search }) =>
				redirect(
					AppRoute.StatusPage({
						pageId,
						search:
							search.tab === "settings" || search.tab === "json" ? { view: search.tab } : {},
					}),
					true,
				),
			/** The Releases pages left for the service page, which judges each deploy where it ran. */
			Releases: ({ search }) =>
				redirect(
					AppRoute.Services({
						search: {
							startTime: search.startTime,
							endTime: search.endTime,
							timePreset: search.timePreset,
						},
					}),
					true,
				),
			/** A release named with its service opens that service's deploy drawer; without one, the services. */
			Release: ({ commitSha, search }) =>
				redirect(
					search.service === undefined
						? AppRoute.Services({
								search: {
									startTime: search.startTime,
									endTime: search.endTime,
									timePreset: search.timePreset,
								},
							})
						: AppRoute.Service({
								serviceName: search.service,
								// The Releases pages read a week by default: a link with no window keeps that week,
								// so the deploy is still in range when the drawer looks for it.
								search: {
									deploy: commitSha,
									environments: search.environments,
									startTime: search.startTime,
									endTime: search.endTime,
									timePreset:
										search.timePreset ??
										(search.startTime === undefined ? "7d" : undefined),
								},
							}),
					true,
				),
			RecommendationsIndex: () => redirect(AppRoute.Settings({ search: { tab: "ingestion" } }), true),
			InfraKubernetes: ({ search }) => redirect(AppRoute.InfraKubernetesPods({ search }), true),
			ErrorIssues: (issues) => redirect(AppRoute.Errors({ search: errorsSearchOf(issues) }), true),
			SecurityLegacyRuns: ({ search }) => redirect(AppRoute.SecurityCodeRuns({ search }), true),
			SecurityLegacyRun: ({ runId }) => redirect(AppRoute.SecurityRun({ runId }), true),
			SecurityLegacyFinding: ({ targetId, fingerprint }) =>
				redirect(AppRoute.SecurityFinding({ targetId, fingerprint }), true),
		},
		() => Option.none(),
	)

const isLlmEvalsRoute = AppRoute.isAnyOf(["AgentSessionEvals", "AgentSessionEvaluator"])

const isCodeStatusTab = Schema.is(SecurityFindingStatusTab)
const isCodeSeverity = Schema.is(Schema.Literals(["critical", "high", "medium", "low", "informational"]))

/** An old code audit link to `/security/findings`, kept to what the code audit's list reads. */
const codeFindingsOf = ({ search }: typeof AppRoute.SecurityFindings.Type) =>
	AppRoute.SecurityCodeFindings({
		search: {
			...(search.q === undefined ? undefined : { q: search.q }),
			...(isCodeStatusTab(search.status) ? { status: search.status } : undefined),
			...(isCodeSeverity(search.severity) ? { severity: search.severity } : undefined),
		},
	})

/**
 * Where a rollout decides the page: `/security` opens All findings with `securityPosture`, the code
 * audit without it, which also takes `/security/findings` (its old address). A route an org outside
 * its rollout cannot open goes home (`/agent-sessions/evals` without `llmEvals`).
 */
export const flaggedRouteRedirect = (
	route: AppRoute,
	flags: Pick<OrganizationFeatureFlags, "llmEvals" | "securityPosture">,
): Option.Option<Redirect> => {
	if (route._tag === "Security")
		return redirect(
			flags.securityPosture ? AppRoute.SecurityFindings({ search: {} }) : AppRoute.SecurityCode(),
			true,
		)
	if (route._tag === "SecurityFindings" && !flags.securityPosture)
		return redirect(codeFindingsOf(route), true)
	if (
		(route._tag === "SecurityCompliance" ||
			route._tag === "SecuritySecrets" ||
			route._tag === "SecurityIac") &&
		!flags.securityPosture
	)
		return redirect(AppRoute.SecurityCode(), true)
	return !flags.llmEvals && isLlmEvalsRoute(route)
		? redirect(AppRoute.Home({ search: {} }), true)
		: Option.none()
}

const isSecurityRoute = AppRoute.isAnyOf([
	"Security",
	"SecurityCode",
	"SecurityCodeFindings",
	"SecurityCodeRuns",
	"SecurityExposure",
	"SecurityRuntimes",
	"SecuritySecrets",
	"SecurityIac",
	"SecurityDependencies",
	"SecurityAuditLog",
	"SecurityCloud",
	"SecurityCloudFinding",
	"SecurityDevices",
	"SecurityFindings",
	"SecurityCompliance",
	"SecurityDetections",
	"SecurityDetectionNew",
	"SecurityRun",
	"SecurityFinding",
])

/**
 * The Security Center needs `security:manage`: anyone else opening it goes home. Safesight's home is
 * the Security Center, so there they go to Settings.
 */
export const securityRouteRedirect = (
	route: AppRoute,
	canReadSecurity: boolean,
	isSafesight = false,
): Option.Option<Redirect> =>
	!canReadSecurity && isSecurityRoute(route)
		? redirect(isSafesight ? AppRoute.Settings({ search: {} }) : AppRoute.Home({ search: {} }), true)
		: Option.none()

// What the Safesight build opens: the Security Center, where its sources connect (Sources and
// Integrations), settings and account, and the sign-in, onboarding and plan pages.
const isSafesightRoute = AppRoute.isAnyOf([
	"Security",
	"SecurityCode",
	"SecurityCodeFindings",
	"SecurityCodeRuns",
	"SecurityExposure",
	"SecurityRuntimes",
	"SecuritySecrets",
	"SecurityIac",
	"SecurityDependencies",
	"SecurityCloudFinding",
	"SecurityCloud",
	"SecurityDevices",
	"SecurityFindings",
	"SecurityCompliance",
	"SecurityAuditLog",
	"SecurityDetections",
	"SecurityDetectionNew",
	"SecurityRun",
	"SecurityFinding",
	"SecurityLegacyRuns",
	"SecurityLegacyRun",
	"SecurityLegacyFinding",
	// A detection opens an alert incident, and alert emails link to it and to its rule.
	"AlertIncident",
	"AlertRule",
	"AlertRuleLegacy",
	// Public pages: a shared link and a status page.
	"Share",
	"StatusPageView",
	"Sources",
	"SourcesNew",
	"Source",
	"Integrations",
	"Connectors",
	"Settings",
	"Developer",
	"RoleEditor",
	"BillingAiCredits",
	"Account",
	"CliLogin",
	"McpAuthorize",
	"QuickStart",
	"SelectPlan",
	"SignIn",
	"SignUp",
	"OrgRequired",
	"Unsubscribe",
	"NotFound",
])

/** The Safesight build has no telemetry pages: home and anything outside its set open `/security`. */
export const brandRouteRedirect = (route: AppRoute, isSafesight: boolean): Option.Option<Redirect> =>
	isSafesight && !isSafesightRoute(route) ? redirect(AppRoute.Security(), true) : Option.none()

// What a role limited to namespaces can open: the telemetry pages whose reads the API keeps to
// its namespaces, the account, sign-in and plan pages every member has, and the status pages a
// role may post to. The API refuses the rest.
const isScopedRoleRoute = AppRoute.isAnyOf([
	"Services",
	"Service",
	"Traces",
	"Trace",
	"Logs",
	"Log",
	"Account",
	"Settings",
	"RoleEditor",
	"StatusPages",
	"StatusPage",
	"StatusPageView",
	"CliLogin",
	"McpAuthorize",
	"QuickStart",
	"SelectPlan",
	"SignIn",
	"SignUp",
	"OrgRequired",
	"Unsubscribe",
	"Share",
	"NotFound",
])

/**
 * A role limited to namespaces opening a page it cannot read goes to Services, its first page.
 * Safesight has no Services (it would send them on to Security and back), so there it is Settings.
 */
export const scopedRoleRedirect = (
	route: AppRoute,
	isScoped: boolean,
	isSafesight = false,
): Option.Option<Redirect> =>
	isScoped && !isScopedRoleRoute(route)
		? redirect(isSafesight ? AppRoute.Settings({ search: {} }) : AppRoute.Services({ search: {} }), true)
		: Option.none()
