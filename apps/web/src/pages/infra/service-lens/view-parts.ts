/** The lens's smaller parts (Effect UI): the workload line, the empty states, the pods and their nodes. */
import { TextLink } from "@maple/views/kit/TextLink"
import type { Html } from "effect/ui/html"
import { countLabel, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { DocsLink } from "@maple/views/kit/DocsLink"
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyMessage,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { docsUrl } from "../../../kit/docs"
import { shownTimeSearch, type TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import type { InfraKubernetesServiceSearch } from "../../../route/search"
import { SectionHeading } from "../../../kit/SectionHeading"
import type { PodRow, PodsPage } from "../../../queries/kubernetes"
import { PodTable, PodTableLoading } from "../kit/PodTable"
import { failureOf, valueOf } from "../kit/results"
import type { LinkedWorkload } from "./derive"
import type { RailState } from "./Rail"

export type Search = typeof InfraKubernetesServiceSearch.Type

export const DEFAULT_PRESET = "12h"

/** The workload, its namespace and cluster, and the service's own page. */
export const WorkloadMeta = <M>(
	h: Html.H<M>,
	search: Search,
	serviceName: string,
	workload: LinkedWorkload | null,
) =>
	workload === null
		? null
		: HStack(h, {
				align: "center",
				wrap: true,
				className: "gap-x-4 gap-y-1 pt-1 font-mono text-2xs text-muted-foreground",
			}).children(
				TextLink(h, {
					href: hrefOf(
						AppRoute.InfraKubernetesWorkload({
							kind: workload.workloadKind,
							workloadName: workload.workloadName,
							search: {
								...shownTimeSearch(search, DEFAULT_PRESET),
								namespace: workload.namespace || undefined,
							},
						}),
					),
					tone: "muted",
				}).children(workload.workloadKind, " ", workload.workloadName),
				workload.namespace ? h.span.children("ns ", workload.namespace) : null,
				workload.clusterName ? h.span.children("cluster ", workload.clusterName) : null,
				TextLink(h, {
					href: hrefOf(
						AppRoute.Service({ serviceName, search: shownTimeSearch(search, DEFAULT_PRESET) }),
					),
					tone: "primary",
					weight: "normal",
				}).children("Open the service"),
			)

const LensEmpty = <M>(
	h: Html.H<M>,
	options: Readonly<{
		icon: "GridIcon" | "KubernetesIcon"
		title: ReadonlyArray<string>
		description: string
	}>,
	hasDocs: boolean,
	className: string,
) =>
	Empty(h, className).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, options.icon, { size: 16 })),
			EmptyTitle(h).children(...options.title),
			EmptyDescription(h).children(options.description),
		),
		hasDocs ? DocsLink(h, docsUrl("kubernetes")) : null,
	)

/** The picked service has no workload the lens can follow. */
export const NoWorkload = <M>(h: Html.H<M>, serviceName: string) =>
	LensEmpty(
		h,
		{
			icon: "GridIcon",
			title: ["No Kubernetes workload for ", serviceName],
			description:
				"Maple links a service to its pods through the k8s.deployment.name (or statefulset / daemonset) attribute on its spans. Enable the k8sattributes processor in the Helm chart so the collector tags them.",
		},
		true,
		"py-16",
	)

/** The lens with nothing picked yet. */
export const PickAService = <M>(h: Html.H<M>, rail: RailState) =>
	!rail.isLoading && rail.services.length === 0
		? LensEmpty(
				h,
				{
					icon: "KubernetesIcon",
					title: ["No linked services"],
					description:
						"No services are linked to Kubernetes workloads yet. The Helm chart's k8sattributes processor tags spans with their workload.",
				},
				true,
				"py-24",
			)
		: LensEmpty(
				h,
				{
					icon: "KubernetesIcon",
					title: ["Pick a service"],
					description:
						"This view answers one question: whether Kubernetes is why a service got slow. It needs a service to ask it about. The rail is sorted worst-first.",
				},
				false,
				"py-24",
			)

export type PodsSectionInputs<M> = Readonly<{
	timeSearch: TimeSearch
	referenceTime: string
	nowMs: number
	timeZone: string
	onRetry: M
}>

/** The pods behind the service, worst first. */
export const PodsSection = <M>(
	h: Html.H<M>,
	inputs: PodsSectionInputs<M>,
	pods: AsyncResult.AsyncResult<PodsPage, LoadFailure>,
) => {
	const page = valueOf(pods)
	const shown = page?.data ?? []
	const total = page?.totalCount ?? 0
	const failure = failureOf(pods)
	return h.section.class("space-y-2.5").children(
		SectionHeading(h, {
			title: "The pods behind this service",
			hint: "worst first, by peak saturation",
			actions: Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
				total > shown.length
					? `Top ${shown.length} of ${formatNumber(total)}`
					: countLabel(total, "pod"),
			),
		}),
		page !== null
			? page.data.length === 0
				? EmptyMessage(h, { dashed: true, className: "py-12" }).children(
						"No pods reported for this workload in this window",
					)
				: PodTable(h, page.data, {
						sortBy: "saturation",
						sortDir: "desc",
						timeSearch: inputs.timeSearch,
						isWaiting: AsyncResult.isSuccess(pods) && pods.waiting,
						referenceTime: inputs.referenceTime,
						nowMs: inputs.nowMs,
						timeZone: inputs.timeZone,
						restarts: Option.none(),
					})
			: failure !== null
				? ErrorState(h, { failure, title: "Couldn't load pods", onRetry: inputs.onRetry })
				: PodTableLoading(h),
	)
}

/** Which nodes the service landed on; nothing for one node. */
export const PodDistribution = <M>(
	h: Html.H<M>,
	pods: ReadonlyArray<PodRow>,
	isWaiting: boolean,
	timeSearch: TimeSearch = {},
) => {
	const byNode = Arr.sort(
		[
			...Arr.reduce(
				pods,
				new Map<string, { node: string; cluster: string; count: number; worst: number }>(),
				(map, pod) => {
					const node = pod.nodeName || "unknown"
					const cluster = pod.clusterName
					const key = `${cluster}/${node}`
					const existing = map.get(key) ?? { node, cluster, count: 0, worst: 0 }
					return map.set(key, {
						node,
						cluster,
						count: Num.increment(existing.count),
						worst: Num.ReducerMax.combine(existing.worst, pod.saturation),
					})
				},
			).entries(),
		],
		(a: readonly [string, { worst: number }], b: readonly [string, { worst: number }]) =>
			b[1].worst > a[1].worst ? 1 : b[1].worst < a[1].worst ? -1 : 0,
	)
	if (byNode.length <= 1) return null
	return h.section
		.attrs({
			class: cn("space-y-2.5", refreshingClass(isWaiting)),
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.children(
			SectionHeading(h, { title: "Spread across nodes" }),
			HStack(h, { gap: "2", align: "stretch", wrap: true }).children(
				...Arr.map(byNode, ([key, { node, cluster, count, worst }]) =>
					SelectableRow(h, {
						isSelected: false,
						href: hrefOf(
							AppRoute.InfraKubernetesNode({
								nodeName: node,
								search: { ...timeSearch, cluster },
							}),
						),
						className:
							"flex items-center gap-2.5 rounded-md border px-2.5 py-1.5 font-mono text-2xs hover:bg-surface-sunken active:bg-surface-sunken",
					})
						.key(key)
						.children(
							Typography(h, { tone: "foreground" }).children(node),
							...(cluster
								? [Typography(h, { tone: "muted" }).children("cluster ", cluster)]
								: []),
							Typography(h, { tone: "muted" }).children(countLabel(count, "pod")),
							Typography(h, { tone: "muted", numeric: true }).children(
								"worst ",
								formatPercent(worst),
							),
						),
				),
			),
		)
}
