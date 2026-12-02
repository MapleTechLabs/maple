import { Array, Option, Predicate, Schema, Record as Rec } from "effect"
import { AsyncData, Subscription } from "foldkit"
import type { Command } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import type { Resources } from "../platform/resources"
import { AppRoute } from "../route"
import type { BreadcrumbEntry } from "../shell"
import type { PageSourceRef } from "../shell/source-link"
import type {
	PageContext,
	PageHost,
	PageMessageBase,
	PageOutMessage,
	PageSlotBase,
	PageStep,
	PageViewInputs,
} from "./contract"
import * as AgentSessionsNative from "../native/pages/agent-sessions"
import * as McpNative from "../native/pages/mcp"
import * as AlertEditor from "../native/pages/alerts/rule-editor"
import * as AlertsHub from "../native/pages/alerts/hub"
import * as AnomalyDetail from "../native/pages/anomalies"
import * as AlertIncident from "../native/pages/alerts/incident"
import * as AlertRule from "../native/pages/alerts/rule"
import * as AlertsUptimeMonitor from "../native/pages/alerts/uptime-monitor"
import * as AlertsUptimeNew from "../native/pages/alerts/uptime-form"
import * as AlertsSlo from "../native/pages/alerts/slo"
import * as AlertsSloNew from "../native/pages/alerts/slo-form"
import * as AlertsSchedule from "../native/pages/alerts/schedule"
import * as AlertsScheduleNew from "../native/pages/alerts/schedule-form"
import * as AlertsEscalationChain from "../native/pages/alerts/escalation-chain"
import * as IngestRuleEditor from "../native/pages/settings/ingest-rule"
import * as BillingAiCredits from "../native/pages/settings/ai-credits"
import * as RoleEditor from "../native/pages/settings/role"
import * as DashboardsList from "../native/pages/dashboards/list"
import * as DashboardTemplates from "../native/pages/dashboards/templates"
import * as DashboardView from "../native/pages/dashboards/view"
import * as DashboardWidget from "../native/pages/dashboards/widget"
import * as CodeReviewAnalytics from "../native/pages/code-review/analytics"
import * as CodeReviewCi from "../native/pages/code-review/ci"
import * as CodeReviewIssues from "../native/pages/code-review/issues"
import * as CodeReviewPullRequests from "../native/pages/code-review/pull-requests"
import * as CodeReviewTeam from "../native/pages/code-review/team"
import * as CodeReviewSettings from "../native/pages/code-review/settings"
import * as SecurityAuditLog from "../native/pages/security/audit-log"
import * as SecurityDetectionNew from "../native/pages/security/detection-form"
import * as SecurityDetections from "../native/pages/security/detections"
import * as SecurityDependencies from "../native/pages/security/dependencies"
import * as SecurityFinding from "../native/pages/security/finding"
import * as SecurityRun from "../native/pages/security/run"
import * as SecurityTabs from "../native/pages/security/tabs"
import * as SecurityTelemetry from "../native/pages/security/telemetry"
import * as SecurityCloud from "../native/pages/security/cloud"
import * as SecurityDevices from "../native/pages/security/devices"
import * as SecurityFindings from "../native/pages/security/findings"
import * as SecurityCompliance from "../native/pages/security/compliance"
import * as SecurityRepoScan from "../native/pages/security/repo-scan"
import * as ErrorsHub from "../native/pages/errors"
import * as ErrorIssue from "../native/pages/error-issue"
import * as InfraContainer from "../native/pages/infra/container-detail"
import * as InfraContainers from "../native/pages/infra/containers-list"
import * as InfraHost from "../native/pages/infra/host-detail"
import * as InfraHosts from "../native/pages/infra/hosts-list"
import * as InfraKubernetesNode from "../native/pages/infra/node-detail"
import * as InfraKubernetesNodes from "../native/pages/infra/nodes-list"
import * as InfraKubernetesPod from "../native/pages/infra/pod-detail"
import * as InfraKubernetesPods from "../native/pages/infra/pods-list"
import * as InfraKubernetesService from "../native/pages/infra/service-lens"
import * as InfraOverview from "../native/pages/infra/overview"
import * as InfraKubernetesWorkload from "../native/pages/infra/workload-detail"
import * as InfraKubernetesWorkloads from "../native/pages/infra/workloads-list"
import * as InfraCloudflare from "../native/pages/infra-integrations/cloudflare-list"
import * as InfraCloudflareWorker from "../native/pages/infra-integrations/cloudflare-worker"
import * as InfraCloudflareZone from "../native/pages/infra-integrations/cloudflare-zone"
import * as InfraAws from "../native/pages/infra-integrations/aws-list"
import * as InfraAwsResource from "../native/pages/infra-integrations/aws-resource"
import * as InfraGcp from "../native/pages/infra-integrations/gcp-list"
import * as InfraGcpWorkload from "../native/pages/infra-integrations/gcp-workload"
import * as InfraPlanetscaleDatabase from "../native/pages/infra-integrations/planetscale-db"
import * as InfraPlanetscale from "../native/pages/infra-integrations/planetscale-list"
import * as InfraRailway from "../native/pages/infra-integrations/railway-list"
import * as InfraRailwayService from "../native/pages/infra-integrations/railway-service"
import * as InfraVercel from "../native/pages/infra-integrations/vercel-list"
import * as InfraVercelProject from "../native/pages/infra-integrations/vercel-project"
import * as InfraSupabase from "../native/pages/infra-integrations/supabase-list"
import * as InfraSupabaseProject from "../native/pages/infra-integrations/supabase-project"
import * as Integrations from "../native/pages/integrations"
import * as InvestigationDetail from "../native/pages/investigations/detail"
import * as InvestigationsList from "../native/pages/investigations/list"
import * as LogsList from "../native/pages/logs/list"
import * as LogPage from "../native/pages/logs/log"
import * as Metrics from "../native/pages/metrics"
import * as TraceDetail from "../native/pages/traces/trace"
import * as TracesList from "../native/pages/traces/list"
import * as Analytics from "../native/pages/analytics"
import * as ProductAnalytics from "../native/pages/product-analytics"
import * as Cost from "../native/pages/cost/main"
import * as CostBudgetNew from "../native/pages/cost/budget-form"
import * as CostBudgets from "../native/pages/cost/budgets"
import * as Overview from "../native/pages/overview"
import * as Recommendation from "../native/pages/recommendations"
import * as ServiceMap from "../native/pages/service-map"
import * as Replays from "../native/pages/replays"
import * as Users from "../native/pages/users"
import * as ServicesList from "../native/pages/services"
import * as ServiceDetail from "../native/pages/service-detail"
import * as Settings from "../native/pages/settings/page"
import * as Account from "../native/pages/settings/account"
import * as McpPage from "../native/pages/settings/mcp"
import * as Share from "../native/pages/share"
import * as SourcesList from "../native/pages/sources"
import * as SourcesNew from "../native/pages/sources/connect"
import * as SourceDetail from "../native/pages/sources/detail"
import * as StatusPageBuilder from "../native/pages/status-pages/builder"
import * as StatusPageEditor from "../native/pages/status-pages/editor"
import * as StatusPagesList from "../native/pages/status-pages/list"
import * as StatusPageViewer from "../native/pages/status-pages/viewer"

/**
 * Every page, registered once. Adding a page: import its module and append `X.page` below;
 * that is the only shared file a page touches. Shell routes without a page render the placeholder.
 */
export const pages = [
	ServicesList.listPage,
	Overview.page,
	Metrics.browsePage,
	Metrics.metricPage,
	ErrorsHub.hubPage,
	ErrorIssue.page,
	TracesList.page,
	TraceDetail.page,
	LogsList.page,
	LogPage.page,
	ServiceDetail.detailPage,
	AlertsHub.page,
	AlertIncident.page,
	AlertRule.page,
	AlertsUptimeMonitor.page,
	AlertsUptimeNew.page,
	AlertsSlo.page,
	AlertsSloNew.page,
	AlertsSchedule.page,
	AlertsScheduleNew.page,
	AlertsEscalationChain.page,
	StatusPagesList.page,
	StatusPageBuilder.page,
	StatusPageEditor.page,
	StatusPageViewer.page,
	AlertEditor.page,
	ServiceMap.page,
	InfraHosts.page,
	InfraHost.page,
	InfraContainers.page,
	InfraContainer.page,
	InfraKubernetesPods.page,
	InfraKubernetesPod.page,
	InfraKubernetesNodes.page,
	InfraKubernetesNode.page,
	InfraKubernetesWorkloads.page,
	InfraKubernetesWorkload.page,
	InfraKubernetesService.page,
	InfraOverview.page,
	InfraRailway.page,
	InfraRailwayService.page,
	InfraVercel.page,
	InfraVercelProject.page,
	InfraSupabase.page,
	InfraSupabaseProject.page,
	InfraPlanetscale.page,
	InfraPlanetscaleDatabase.page,
	InfraAws.page,
	InfraAwsResource.page,
	InfraGcp.page,
	InfraGcpWorkload.page,
	InfraCloudflare.page,
	InfraCloudflareWorker.page,
	InfraCloudflareZone.page,
	DashboardsList.page,
	DashboardView.page,
	DashboardTemplates.page,
	DashboardWidget.page,
	CodeReviewAnalytics.page,
	CodeReviewIssues.page,
	CodeReviewPullRequests.page,
	CodeReviewTeam.page,
	CodeReviewSettings.page,
	CodeReviewCi.page,
	SecurityTabs.page,
	SecurityTelemetry.page,
	SecurityCloud.page,
	SecurityDevices.page,
	SecurityFindings.page,
	SecurityCompliance.page,
	SecurityDependencies.page,
	SecurityRepoScan.secretsPage,
	SecurityRepoScan.iacPage,
	SecurityAuditLog.page,
	SecurityDetections.page,
	SecurityDetectionNew.page,
	SecurityRun.page,
	SecurityFinding.page,
	AgentSessionsNative.agentSessionsPage,
	AgentSessionsNative.toolsPage,
	AgentSessionsNative.evalsPage,
	AgentSessionsNative.evaluatorPage,
	McpNative.serversPage,
	McpNative.serverPage,
	McpNative.toolPage,
	McpNative.sessionsPage,
	McpNative.sessionPage,
	AgentSessionsNative.toolPage,
	AgentSessionsNative.sessionPage,
	Integrations.page,
	Recommendation.page,
	AnomalyDetail.page,
	InvestigationsList.page,
	InvestigationDetail.page,
	Settings.page,
	IngestRuleEditor.page,
	BillingAiCredits.page,
	RoleEditor.page,
	McpPage.page,
	SourcesList.page,
	SourcesNew.page,
	SourceDetail.page,
	Account.page,
	Replays.listPage,
	Replays.detailPage,
	Users.listPage,
	Users.detailPage,
	Share.page,
	Analytics.page,
	ProductAnalytics.page,
	Cost.page,
	CostBudgets.page,
	CostBudgetNew.page,
]

/** Public routes a page renders bare, outside the shell (`/share/$token`). */
export const isBarePageRoute = AppRoute.isAnyOf(["Share"])

export const PageSlot = Schema.Union(Array.map(pages, (page) => page.Slot))
export type PageSlot = typeof PageSlot.Type

export const PageMessage = Schema.Union(Array.map(pages, (page) => page.Wrapped))
export type PageMessage = typeof PageMessage.Type

/** The page slot after a transition, with the Commands and OutMessage that came with it. */
export interface PageTransition {
	readonly slot: PageSlot | null
	readonly commands: ReadonlyArray<Command.Command<PageMessage, never, Resources>>
	readonly outMessage: Option.Option<PageOutMessage>
}

const unchanged = (slot: PageSlot | null): PageTransition => ({
	slot,
	commands: [],
	outMessage: Option.none(),
})

const toTransition = (step: Option.Option<PageStep<PageSlot, PageMessage>>, fallback: PageSlot | null) =>
	Option.match(step, { onNone: () => unchanged(fallback), onSome: (found): PageTransition => found })

const pageById = (id: string) => Array.findFirst(pages, (page) => page.id === id)

/**
 * Route entry: keep the instance when its key and org are unchanged (it gets `routeChanged`),
 * otherwise revive a parked instance of the route's page or build it, as instance `nextInstance`.
 */
export const enterRoute = (
	current: PageSlot | null,
	route: AppRoute,
	context: PageContext,
	nextInstance: number,
	parked: ReadonlyArray<PageSlot> = [],
): PageTransition =>
	Option.match(
		Array.findFirst(pages, (page) => Option.isSome(page.keyOf(route))),
		{
			onNone: () => unchanged(null),
			onSome: (page) => {
				const isSameInstance =
					current !== null &&
					current._tag === page.id &&
					current.orgId === context.orgId &&
					Option.contains(page.keyOf(route), current.key)
				if (isSameInstance) return toTransition(page.routeChanged(current, route, context), current)
				const revived = Option.flatMap(
					Array.findFirst(
						parked,
						(slot) => slot._tag === page.id && Option.contains(page.keyOf(route), slot.key),
					),
					(slot): Option.Option<PageStep<PageSlot, PageMessage>> =>
						page.revive(slot, route, context, nextInstance),
				)
				return Option.isSome(revived)
					? toTransition(revived, null)
					: toTransition(page.init(route, context, nextInstance), null)
			},
		},
	)

/** Some `AsyncData` in the Model passes `test`. */
const someAsyncData =
	(test: (data: AsyncData.AsyncData<unknown, unknown>) => boolean) =>
	(value: unknown): boolean => {
		if (Array.isArray(value)) return Array.some(value, someAsyncData(test))
		if (!Predicate.isReadonlyObject(value)) return false
		// An `AsyncData`'s own data holds no requests: rows are not walked.
		if (AsyncData.isAsyncData(value)) return test(value)
		return Array.some(Rec.values(value), someAsyncData(test))
	}

/** Some `AsyncData` in the Model is in flight; its answer would be dropped while parked. */
const hasLoadInFlight = someAsyncData(AsyncData.isPending)

/** How many left pages are kept to revive; each holds its last data. */
const PARKED_PAGES_MAX = 4

/** The parked pages after leaving `left` for `entered`: newest first, the entered one taken out. */
export const parkPages = (
	parked: ReadonlyArray<PageSlot>,
	left: PageSlot | null,
	entered: PageSlot | null,
): ReadonlyArray<PageSlot> => {
	const isLeft =
		left !== null &&
		pageIdentity(left) !== pageIdentity(entered) &&
		Array.some(pages, (page) => page.id === left._tag && page.isRevivable) &&
		!hasLoadInFlight(left.model)
	const sameSlot = (a: PageSlotBase, b: PageSlotBase) => a._tag === b._tag && a.key === b.key
	const kept = Array.filter(
		[...(isLeft ? [left] : []), ...parked],
		(slot) => entered === null || (slot.orgId === entered.orgId && !sameSlot(slot, entered)),
	)
	const next = Array.dedupeWith(kept, sameSlot).slice(0, PARKED_PAGES_MAX)
	// Nothing parked or taken out: the same array, so the root Model can stay the same reference.
	return next.length === parked.length && Array.every(next, (slot, index) => slot === parked[index])
		? parked
		: next
}

/** Link intent (`page/preload.ts`): the route's page's preload Commands, or none. */
export const preloadRoute = (
	route: AppRoute,
	context: PageContext,
	nowMs: number,
): ReadonlyArray<Command.Command<PageMessage, never, Resources>> =>
	Option.getOrElse(
		Array.findFirst(pages, (page) => Option.isSome(page.keyOf(route))).pipe(
			Option.flatMap(
				(page): Option.Option<ReadonlyArray<Command.Command<PageMessage, never, Resources>>> =>
					page.preload(route, context, nowMs),
			),
		),
		() => [],
	)

/** A page instance's identity: a new one starts with nothing held. */
export const pageIdentity = (slot: PageSlotBase | null): string =>
	slot === null ? "" : `${slot._tag}:${slot.key}:${slot.orgId}:${slot.instance}`

export const updatePage = (
	current: PageSlot | null,
	message: PageMessageBase,
	context: PageContext,
): PageTransition =>
	current === null
		? unchanged(current)
		: Option.match(pageById(message._tag), {
				onNone: () => unchanged(current),
				onSome: (page) => toTransition(page.update(current, message, context), current),
			})

/** Widens one page's step to the registry's transition union (the per-page types do not unify). */
const toHeld = (step: Option.Option<PageStep<PageSlot, PageMessage>>): Option.Option<PageTransition> => step

/**
 * A navigation to `route` that would drop the open instance, held by a page that
 * blocks it; `None` lets it through (no page, a page that allows it, or the same instance).
 */
export const blockNavigation = (
	current: PageSlot | null,
	route: AppRoute,
	url: string,
	context: PageContext,
): Option.Option<PageTransition> => {
	if (current === null) return Option.none()
	const isSameInstance = Array.some(
		pages,
		(page) => page.id === current._tag && Option.contains(page.keyOf(route), current.key),
	)
	if (isSameInstance) return Option.none()
	return Option.flatMap(pageById(current._tag), (page) =>
		toHeld(page.blockedNavigation(current, url, context)),
	)
}

/** The open instance holds unsaved state, so a reload or tab close asks first (`beforeunload`). */
export const isBlockingUnload = (current: PageSlot | null): boolean =>
	current !== null && Option.exists(pageById(current._tag), (page) => page.isBlockingNavigation(current))

export const changeContext = (current: PageSlot | null, context: PageContext): PageTransition =>
	current === null
		? unchanged(current)
		: Option.match(pageById(current._tag), {
				onNone: () => unchanged(current),
				onSome: (page) => toTransition(page.contextChanged(current, context), current),
			})

export const settleInfraSurfaces = (current: PageSlot | null, context: PageContext): PageTransition =>
	current === null
		? unchanged(current)
		: Option.match(pageById(current._tag), {
				onNone: () => unchanged(current),
				onSome: (page) => toTransition(page.infraSurfacesSettled(current, context), current),
			})

export const pageBreadcrumbs = (slot: PageSlotBase): ReadonlyArray<BreadcrumbEntry> =>
	Option.match(pageById(slot._tag), { onNone: () => [], onSome: (page) => page.breadcrumbs(slot) })

/** The source the page's data comes from, for the top bar's link. */
export const pageSource = (slot: PageSlotBase): PageSourceRef | null =>
	Option.match(pageById(slot._tag), { onNone: () => null, onSome: (page) => page.source(slot) })

/** The page links to its source, so entering it reads the org's sources. */
export const pageHasSource = (slot: PageSlotBase): boolean =>
	Option.match(pageById(slot._tag), { onNone: () => false, onSome: (page) => page.hasSource })

export const pageSubscriptions = Subscription.aggregate<PageHost, PageMessage, Resources>()(
	...Array.map(pages, (page) => page.subscriptions),
)

/** The page's view boundary: a new instance (another org on the same route, too) mounts afresh. */
export const pageSlotId = (slot: PageSlotBase): string => `page:${pageIdentity(slot)}`

/**
 * A `slotId` only scopes dispatch, so the instance's identity also keys the DOM: dashboard A to B
 * would otherwise patch A's tree in place and B's `OnMount` hooks (the grid measure) never run.
 */
const keyedByInstance = <ParentMessage>(h: HtmlBuilder<ParentMessage>, key: string, child: Html): Html =>
	h.keyed("div")(key, [h.Class("contents")], [child])

/** Embeds the active page under `pageSlotId`. */
export const viewPage = <ParentMessage>(
	h: HtmlBuilder<ParentMessage>,
	slot: PageSlotBase,
	inputs: PageViewInputs,
	toParentMessage: (message: PageMessage) => ParentMessage,
): Html =>
	Option.match(pageById(slot._tag), {
		onNone: () => h.empty,
		onSome: (page) =>
			keyedByInstance(
				h,
				pageSlotId(slot),
				h.submodel({
					slotId: pageSlotId(slot),
					model: slot,
					view: page.hostView,
					viewInputs: inputs,
					toParentMessage,
				}),
			),
	})

/** The active page's top-bar actions, or nothing. */
export const viewPageTopbarActions = <ParentMessage>(
	h: HtmlBuilder<ParentMessage>,
	slot: PageSlotBase,
	inputs: PageViewInputs,
	toParentMessage: (message: PageMessage) => ParentMessage,
): Html =>
	Option.match(pageById(slot._tag), {
		onNone: () => h.empty,
		onSome: (page) =>
			keyedByInstance(
				h,
				`page-topbar:${pageIdentity(slot)}`,
				h.submodel({
					slotId: `page-topbar:${pageIdentity(slot)}`,
					model: slot,
					view: page.hostTopbarActions,
					viewInputs: inputs,
					toParentMessage,
				}),
			),
	})
