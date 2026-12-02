// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Google Cloud list's states (Effect UI), as the Foldkit `gcp/list/view`: connection, fleet, view. */
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { AsyncResult } from "effect/reactivity"
import type { FleetRead, GcpStatus, Resources, SparkRead } from "../../../../page/infra-integrations/gcp/data"
import { gcpProjectHealth } from "../../../../page/infra-integrations/gcp/list-model"
import { gcpResourcesError, type GcpView } from "../../../../page/infra-integrations/gcp/tabs"
import { providerBrand } from "../../../../page/kit/providers"
import { AppRoute, hrefOf } from "../../../../route"
import { IntegrationConnectCta, IntegrationNotConnected } from "../../../kit/InfraIntegrationParts"
import type { InfraWindow } from "../../../queries/infra"
import { failureOf, valueOf } from "../../infra/kit/results"
import { GcpListMessage as Msg, type GcpSearch, type H } from "./def"
import {
	cloudSqlInstancesOf,
	isMetricsOff,
	listScopeOf,
	type MetricsConnectors,
	noticeOf,
	pageStateOf,
	requestedViewOf,
	sparksOf,
	windowSecondsOf,
} from "./derive"
import { gcpListPageParts, INTRO, type PageParts } from "./ListParts"
import { GcpNotice } from "./Notice"
import { ResourcesView } from "./Resources"

type Result<A> = AsyncResult.AsyncResult<A, LoadFailure>

export type GcpListQueries = Readonly<{
	window: AsyncResult.AsyncResult<InfraWindow, unknown>
	status: Result<GcpStatus>
	fleet: Result<ReadonlyArray<FleetRead>>
	sparks: Result<ReadonlyArray<SparkRead>>
	cloudSqlInventory: Result<Resources>
	resources: Result<Resources>
	chartRuntime: AsyncResult.AsyncResult<unknown, unknown>
	themeColors: AsyncResult.AsyncResult<ThemeColors, unknown>
}>

export type ContentInputs = Readonly<{
	search: GcpSearch
	queries: GcpListQueries
	nowMs: number
	viewHref: (view: GcpView) => string
}>

const infraView = (h: H, inputs: ContentInputs, connectors: MetricsConnectors): PageParts => {
	const { queries, search } = inputs
	const fleet = valueOf(queries.fleet)
	const collecting = connectors.length > 0
	if (isMetricsOff(connectors, fleet))
		return {
			header: INTRO,
			body: [
				IntegrationNotConnected(h, {
					icon: Icon(h, "GoogleCloudIcon", { size: 16 }),
					title: "Turn on metrics for Google Cloud",
					description:
						"Your Google Cloud connections forward logs only. Turn on Metrics and resources under Configure in the Google Cloud integration, then run the setup script.",
					integration: "gcp",
					actionLabel: "Open the integration",
					docsPage: "gcp",
				}),
			],
		}
	const fleetFailure = failureOf(queries.fleet)
	if (fleetFailure !== null)
		return {
			header: INTRO,
			isFailed: true,
			body: [
				ErrorState(h, {
					failure: fleetFailure,
					title: "Couldn't load Google Cloud workloads",
					onRetry: Msg.ClickedRetryFleet(),
				}),
			],
		}
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value : null
	const notice = noticeOf(fleet, connectors, inputs.nowMs)
	const { view } = listScopeOf(search, fleet, collecting)
	const resources = queries.resources
	return gcpListPageParts(h, {
		fleet,
		sparks: sparksOf(window?.window ?? null, valueOf(queries.sparks)),
		windowSeconds: windowSecondsOf(window?.window ?? null),
		cloudSqlInstances: cloudSqlInstancesOf(view, valueOf(queries.cloudSqlInventory)),
		projectHealth: gcpProjectHealth(connectors, inputs.nowMs),
		collecting,
		notice: notice === null ? [] : [GcpNotice(h, notice)],
		resources: (timeSearch) =>
			ResourcesView(
				h,
				search,
				{
					value: valueOf(resources),
					isWaiting: AsyncResult.isSuccess(resources) && resources.waiting,
					failure: failureOf(resources),
				},
				timeSearch,
				gcpResourcesError(connectors),
			),
		state: { ...search, view: requestedViewOf(search) },
		timeSearch: { startTime: search.startTime, endTime: search.endTime, timePreset: search.timePreset },
		theme: valueOf(queries.themeColors),
		isChartReady: AsyncResult.isSuccess(queries.chartRuntime),
		isWaiting: AsyncResult.isSuccess(queries.fleet) && queries.fleet.waiting,
		locale: window?.locale ?? "en-US",
		viewHref: inputs.viewHref,
	})
}

/** Nothing connected: what this page will show, and the way to the connect flow. */
const GcpConnectCta = (h: H) =>
	IntegrationConnectCta(h, {
		brand: providerBrand("gcp"),
		features: [
			{
				label: "Metrics",
				title: "Workloads, no agents",
				description: "Cloud Run, GKE, Compute Engine, Cloud SQL and more, read every 5 minutes.",
			},
			{
				label: "Resources",
				title: "Everything in the scope",
				description: "A project, a folder or the organization, including projects created later.",
			},
			{
				label: "Access",
				title: "Read-only, your choice of setup",
				description: "A Cloud Shell script, the console, Terraform or Alchemy. No keys for Maple.",
			},
		],
		hint: "Connect a project, folder or organization. Its workloads and resources appear here.",
		label: "Connect Google Cloud",
		href: hrefOf(AppRoute.SourcesNew({ search: { integration: "gcp" } })),
	})

const connected = (h: H, inputs: ContentInputs, status: GcpStatus): PageParts => {
	const state = pageStateOf(status, inputs.nowMs)
	switch (state._tag) {
		case "NotConnected":
			return { header: INTRO, body: [GcpConnectCta(h)] }
		case "SetupPending":
			return {
				header: INTRO,
				body: [
					IntegrationNotConnected(h, {
						icon: Icon(h, "GoogleCloudIcon", { size: 16 }),
						title: "Finish setting up Google Cloud",
						description: "Metrics and resources are on, but the setup script hasn't run yet.",
						integration: "gcp",
						actionLabel: "Open the integration",
						docsPage: "gcp",
					}),
				],
			}
		case "Infra":
			return infraView(h, inputs, state.connectors)
	}
}

/** The status first: loading, failed, or what the connections allow. */
export const gcpListContent = (h: H, inputs: ContentInputs): PageParts => {
	const status = valueOf(inputs.queries.status)
	if (status !== null) return connected(h, inputs, status)
	const failure = failureOf(inputs.queries.status)
	return failure === null
		? { header: INTRO, body: [Skeleton(h, { className: "h-64 w-full" })] }
		: {
				header: INTRO,
				isFailed: true,
				body: [
					ErrorState(h, {
						failure,
						title: "Couldn't load the Google Cloud integration",
						onRetry: Msg.ClickedRetryStatus(),
					}),
				],
			}
}
