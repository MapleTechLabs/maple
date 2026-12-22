/** The header, then the projects strip and the current view's band, search and table (Effect UI). */
import type { View } from "effect/ui"
import { pluralize } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { Array as Arr } from "effect"
import type { GcpCloudSqlInstance } from "../model/gcp/inventory"
import {
	GCP_DATABASE_RULES,
	GCP_SERVICE_RULES,
	GCP_SUBSCRIPTION_RULES,
	GCP_WORKLOAD_RULES,
	type GcpFleetRead,
	type GcpProjectHealth,
	type GcpSparks,
	gcpListRows,
	gcpListScope,
	gcpProjectCounts,
	gcpProjectShares,
	gcpViewFailed,
} from "../model/gcp/list-model"
import { GCP_RESOURCES_TAB, GCP_VIEW_SERVICES, type GcpView } from "../model/gcp/tabs"
import { HeroFieldChip } from "../../../kit/InfraIntegrationParts"
import { ViewTabStrip } from "../../../kit/InfraListParts"
import {
	GCP_DATABASE_BAND,
	GCP_SERVICE_BAND,
	GCP_SUBSCRIPTION_BAND,
	gcpBandLoading,
	gcpWorkloadBand,
} from "./Band"
import { ListBody, ProjectsStrip, SHARE_UNIT, ViewToolbar } from "./Body"
import type { GcpListMessage, H } from "./def"
import { ProjectMenu } from "./ProjectMenu"
import type { RowsContext, TimeSearch } from "./Rows"
import {
	databasesTable,
	serviceTable,
	serviceTableLoading,
	servicesTable,
	subscriptionsTable,
} from "./Tables"

type Html = View.Content<GcpListMessage>

export const VIEW_LABEL = {
	services: "Services",
	pubsub: "Pub/Sub",
	cloudSql: "Cloud SQL",
	gke: "GKE",
	computeEngine: "Compute Engine",
	loadBalancing: "Load Balancing",
	resources: "Resources",
} as const satisfies Record<GcpView, string>

const ROWS_NOUN = {
	services: "services",
	pubsub: "subscriptions",
	cloudSql: "instances",
	gke: "containers",
	computeEngine: "VMs",
	loadBalancing: "URL maps",
} as const

const GENERIC_BAND = {
	gke: gcpWorkloadBand("container"),
	computeEngine: gcpWorkloadBand("VM"),
	loadBalancing: gcpWorkloadBand("URL map"),
} as const

/** What the page's title row carries: the description, and the badge beside the title. */
export type HeaderParts = Readonly<{ description?: string | undefined; trailing?: Html | undefined }>

export const INTRO: HeaderParts = {
	description:
		"Workloads and resources of your connected Google Cloud projects, from Cloud Monitoring metrics and Cloud Asset Inventory.",
}

/** "3 projects · Services, Pub/Sub · metrics every 5 minutes", once projects load. */
const loadedDescription = (
	projects: ReadonlyArray<string>,
	views: ReadonlyArray<GcpView>,
): string | undefined => {
	if (projects.length === 0) return INTRO.description
	const kinds = Arr.map(
		Arr.filter(views, (option) => option !== GCP_RESOURCES_TAB),
		(option) => VIEW_LABEL[option],
	)
	return Arr.join(
		[
			`${projects.length} ${pluralize(projects.length, "project")}`,
			...(kinds.length === 0 ? [] : [Arr.join(kinds, ", ")]),
			"metrics every 5 minutes",
		],
		" · ",
	)
}

export type PageParts = Readonly<{
	header: HeaderParts
	tabs?: Html | undefined
	body: ReadonlyArray<Html>
	/** The body is a failure card with Try again, so the header drops Reload. */
	isFailed?: boolean
}>

export type ListPageInput = Readonly<{
	/** Null while loading. */
	fleet: ReadonlyArray<GcpFleetRead> | null
	sparks: GcpSparks
	windowSeconds: number
	cloudSqlInstances: ReadonlyArray<GcpCloudSqlInstance> | undefined
	projectHealth: ReadonlyMap<string, GcpProjectHealth>
	collecting: boolean
	notice: ReadonlyArray<Html>
	resources: (timeSearch: TimeSearch) => Html
	state: Readonly<{
		view?: GcpView | undefined
		q?: string | undefined
		scope?: string | undefined
		project?: string | undefined
		region?: string | undefined
	}>
	timeSearch: TimeSearch
	theme: ThemeColors | null
	isChartReady: boolean
	isWaiting: boolean
	locale: string
	viewHref: (view: GcpView) => string
}>

/** The band, search and table a view will show; the resources view stands in as the services. */
export const gcpViewLoading = (h: H, view: GcpView, query: string | undefined): Html => {
	const shown = view === GCP_RESOURCES_TAB ? "services" : view
	return h.div
		.class("space-y-4")
		.children(
			gcpBandLoading(h),
			ViewToolbar(h, query, ROWS_NOUN[shown]),
			serviceTableLoading(h, GCP_VIEW_SERVICES[shown][0] ?? "cloudRun"),
		)
}

export const gcpListPageParts = (h: H, input: ListPageInput): PageParts => {
	const { fleet, state, isWaiting } = input
	const allRows =
		fleet === null ? null : gcpListRows(fleet, input.sparks, input.windowSeconds, input.cloudSqlInstances)
	const { projects, project, region, inRegion, rows, counts, views, view } = gcpListScope(
		allRows,
		{ view: state.view, project: state.project, region: state.region },
		input.collecting,
	)
	const multiProject = projects.length > 1
	const projectCounts = (name: string) => gcpProjectCounts(inRegion, name, view)
	const ctx: RowsContext = {
		timeSearch: input.timeSearch,
		showProject: multiProject && project === undefined,
		theme: input.theme,
		isChartReady: input.isChartReady,
		locale: input.locale,
	}
	const section = (children: ReadonlyArray<Html>) =>
		h.div
			.attrs({
				class: cn("space-y-4", refreshingClass(isWaiting)),
				"aria-busy": isWaiting ? "true" : undefined,
			})
			.children(...children)
	const body = (): Html => {
		if (view === GCP_RESOURCES_TAB) return input.resources(ctx.timeSearch)
		if (fleet === null) return gcpViewLoading(h, view, state.q)
		const failed = gcpViewFailed(fleet, view)
		switch (view) {
			case "services":
				return section(
					ListBody(h, state, {
						rows: rows.services,
						rules: GCP_SERVICE_RULES,
						spec: GCP_SERVICE_BAND,
						region,
						noun: ROWS_NOUN.services,
						title: "Cloud Run or Cloud Functions",
						failed,
						render: (shown, emptyMessage) => servicesTable(h, shown, emptyMessage, ctx),
					}),
				)
			case "pubsub":
				return section(
					ListBody(h, state, {
						rows: rows.pubsub,
						rules: GCP_SUBSCRIPTION_RULES,
						spec: GCP_SUBSCRIPTION_BAND,
						region,
						noun: ROWS_NOUN.pubsub,
						title: "Pub/Sub",
						failed,
						render: (shown, emptyMessage) => subscriptionsTable(h, shown, emptyMessage, ctx),
					}),
				)
			case "cloudSql":
				return section(
					ListBody(h, state, {
						rows: rows.cloudSql,
						rules: GCP_DATABASE_RULES,
						spec: GCP_DATABASE_BAND,
						region,
						noun: ROWS_NOUN.cloudSql,
						order: "closest to a limit first",
						title: "Cloud SQL",
						failed,
						render: (shown, emptyMessage) => databasesTable(h, shown, emptyMessage, ctx),
					}),
				)
			default:
				return section(
					ListBody(h, state, {
						rows: rows[view],
						rules: GCP_WORKLOAD_RULES,
						spec: GENERIC_BAND[view],
						region,
						noun: ROWS_NOUN[view],
						title: VIEW_LABEL[view],
						failed,
						render: (shown, emptyMessage) =>
							serviceTable(h, view, shown, GENERIC_BAND[view], emptyMessage, ctx),
					}),
				)
		}
	}
	const health = input.projectHealth
	const tabs =
		views.length > 1
			? ViewTabStrip(
					h,
					"Google Cloud views",
					Arr.map(views, (option) => ({
						id: option,
						title:
							option === GCP_RESOURCES_TAB || counts === null
								? VIEW_LABEL[option]
								: `${VIEW_LABEL[option]} ${counts[option]}`,
						href: input.viewHref(option),
					})),
					view,
				)
			: undefined
	return {
		header: {
			description: loadedDescription(projects, views),
			trailing: multiProject
				? ProjectMenu(h, { projects, counts: projectCounts, health, value: project })
				: projects.length === 1
					? HeroFieldChip(h, { label: "project", value: projects[0] ?? "" })
					: undefined,
		},
		tabs,
		// One block: a bare `overflow-hidden` strip would shrink to nothing in the flex scroll area.
		body: [
			h.div
				.class("space-y-6")
				.children(
					...input.notice,
					...(multiProject && project === undefined && view !== GCP_RESOURCES_TAB
						? [
								ProjectsStrip(
									h,
									projects,
									gcpProjectShares(inRegion, view),
									projectCounts,
									health,
									SHARE_UNIT[view],
								),
							]
						: []),
					body(),
				),
		],
	}
}
