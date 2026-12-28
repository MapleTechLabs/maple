import { AppRoute, hrefOf } from "../route/index"
import type { WorkloadKind } from "../queries/kubernetes"
import type { TimeSearch } from "./time-controls"
import { Array as Arr, Option } from "effect"

// The infra pages' view tabs (hosts, Kubernetes) on the kit's `linkTabStrip`, carrying the time window.

/** `onClick` handles a plain click in place of the router; the href still serves new tabs. */
export type TabLink<M = never> = Readonly<{
	id: string
	title: string
	href: string
	onClick?: M | undefined
}>

export { type TimeSearch }

/** Only the window travels between sibling views. */
export const pickTimeSearch = (search: TimeSearch): TimeSearch => ({
	startTime: search.startTime,
	endTime: search.endTime,
	timePreset: search.timePreset,
})

/** The window on screen: with none in the URL it is the page's own default, not the next page's. */
export const shownTimeSearch = (search: TimeSearch, defaultPreset: string): TimeSearch => ({
	...pickTimeSearch(search),
	timePreset: search.timePreset ?? (search.startTime === undefined ? defaultPreset : undefined),
})

export type HostsView = "hosts" | "containers"

export type KubernetesView = "pods" | "workloads" | "nodes" | "services"

const kubernetesViews = (search: TimeSearch, workloadKind?: WorkloadKind): ReadonlyArray<TabLink> => {
	const window = pickTimeSearch(search)
	return [
		{ id: "pods", title: "Pods", href: hrefOf(AppRoute.InfraKubernetesPods({ search: window })) },
		{
			id: "workloads",
			title: "Workloads",
			href: hrefOf(AppRoute.InfraKubernetesWorkloads({ search: { ...window, kind: workloadKind } })),
		},
		{ id: "nodes", title: "Nodes", href: hrefOf(AppRoute.InfraKubernetesNodes({ search: window })) },
		{
			id: "services",
			title: "Services",
			href: hrefOf(AppRoute.InfraKubernetesServices({ search: window })),
		},
	]
}

/** The Kubernetes list pages share one header line under their title. */
export const KUBERNETES_DESCRIPTION =
	"Nodes, pods and workloads from your clusters, with their use against requests and limits."

/** The Kubernetes pages' breadcrumbs: the view crumb links back to its list once a trail follows. */
export const kubernetesBreadcrumbs = (
	view: KubernetesView,
	search: TimeSearch,
	trail: ReadonlyArray<Readonly<{ label: string; href?: string }>> = [],
	/** The workload tab the crumb goes back to; the list opens on deployments without it. */
	workloadKind?: WorkloadKind,
): ReadonlyArray<Readonly<{ label: string; href?: string }>> => {
	const current = Arr.findFirst(kubernetesViews(search, workloadKind), (candidate) => candidate.id === view)
	const title = Option.getOrElse(
		Option.flatMapNullishOr(current, (found) => found.title),
		() => "",
	)
	return [
		{ label: "Infrastructure", href: hrefOf(AppRoute.Infra({ search: pickTimeSearch(search) })) },
		{ label: "Kubernetes", href: hrefOf(AppRoute.InfraKubernetes({ search: pickTimeSearch(search) })) },
		trail.length > 0 && Option.isSome(current)
			? { label: title, href: current.value.href }
			: { label: title },
		...trail,
	]
}
