// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { type AppPreload, preloadQuery, preloadThen } from "../../queries/define"
import {
	type DetailWindow,
	GetServiceDependencies,
	GetServiceDetailOverview,
	GetServiceOperations,
	GetServiceRuntimes,
	GetServiceUsage,
	GetServiceWorkloads,
	ListServiceOpenIssues,
	ResolveServiceDetailWindow,
} from "../../queries/service-detail"
import { DEFAULT_PRESET, tabOf } from "./derive"
import { ServiceDetailPage } from "./ServiceDetailPage"
import {
	dependenciesInput,
	detailInput,
	issuesQuery,
	operationsInput,
	ServiceDetailProps,
	usageInput,
	workloadsInput,
} from "./state"

/** The header's overview on every tab but API, and the overview tab's cards, once the window answered. */
export const serviceDetailReadsAt = (
	props: ServiceDetailProps,
	{ window }: DetailWindow,
): ReadonlyArray<AppPreload> => {
	const { serviceName, search, context } = props
	const { orgId } = context
	const tab = tabOf(search, context)
	const isOverview = tab === "overview"
	return [
		...(tab === "api"
			? []
			: [
					preloadQuery(GetServiceDetailOverview, {
						orgId,
						input: detailInput(serviceName, search, window),
					}),
				]),
		...(isOverview || tab === "operations"
			? [
					preloadQuery(GetServiceOperations, {
						orgId,
						input: operationsInput(serviceName, search, window),
					}),
				]
			: []),
		...(isOverview || tab === "dependencies"
			? [
					preloadQuery(GetServiceDependencies, {
						orgId,
						input: dependenciesInput(serviceName, search, window),
					}),
				]
			: []),
		...(isOverview
			? [
					preloadQuery(GetServiceWorkloads, { orgId, input: workloadsInput(serviceName, window) }),
					preloadQuery(GetServiceRuntimes, { orgId, input: workloadsInput(serviceName, window) }),
					preloadQuery(GetServiceUsage, { orgId, input: usageInput(serviceName, window) }),
					preloadQuery(ListServiceOpenIssues, {
						orgId,
						query: issuesQuery(serviceName, search, window),
					}),
				]
			: []),
	]
}

/** The page's window at `refreshVersion: 0`, then what it resolves. */
export const serviceDetailPreload = (props: ServiceDetailProps): ReadonlyArray<AppPreload> => [
	preloadThen(
		ResolveServiceDetailWindow,
		{
			startTime: props.search.startTime,
			endTime: props.search.endTime,
			preset: props.search.timePreset ?? DEFAULT_PRESET,
			timeZone: props.context.timeZone,
			refreshVersion: 0,
		},
		(window) => serviceDetailReadsAt(props, window),
	),
]

/** The island spec, shared with the shell labs, which mount the page on fixtures under it. */
export const serviceDetailPageSpec: NativePageSpec<"Service", ServiceDetailProps> = {
	routes: ["Service"],
	// One instance per service; tab, environment and window changes arrive as props.
	key: (route) => route.serviceName,
	propsSchema: ServiceDetailProps,
	props: (route, envelope) => ({ serviceName: route.serviceName, search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Services", href: "/services" }],
	preload: (route, envelope) =>
		serviceDetailPreload({ serviceName: route.serviceName, search: route.search, ...envelope }),
}

/** `/services/$serviceName`. */
export const detailPage = defineNativePage("ServiceDetail", ServiceDetailPage, serviceDetailPageSpec)
