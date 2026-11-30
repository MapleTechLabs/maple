import { deriveLensVerdict, lensHeadline, lensSubhead } from "./service-lens-summary"
import { unifiedBucketDomain } from "./bucket-domain"
import { countLabel, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr } from "effect"
import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { ResolveThemeColors } from "@maple/views/charts/theme-colors"
import { AppRoute, hrefOf } from "../../../../route"
import {
	empty,
	emptyDescription,
	emptyHeader,
	emptyMedia,
	emptyMessage,
	emptyTitle,
} from "@maple/views/ui/empty"
import { errorState } from "@maple/views/ui/error-state"
import { icon } from "@maple/views/ui/icon"
import { skeleton } from "@maple/views/ui/skeleton"
import type { PageViewInputs } from "../../../contract"
import { dashboardPage } from "../../../kit/dashboard-page"
import * as Frame from "../../../kit/time-frame"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import { chartLoading } from "@maple/views/ui/chart-state"
import { detailTitle } from "../../../kit/detail-header"
import { heading } from "@maple/views/ui/heading"
import { pageDescription } from "@maple/views/ui/page-layout"
import { docsLink } from "../../../kit/signal-empty-state"
import { sectionHeading } from "../../../kit/section-heading"
import { kubernetesViewTabs } from "../../../kit/view-tabs"
import { lensRail, railState } from "../lens/rail-view"
import type { PodRow } from "../pod-data"
import { podTable, podTableLoading } from "../pod-table"
import { bucketSecondsOf, cpuRowsOf, type LinkedWorkload, linkedWorkload, worstPerBucket } from "./derive"
import { Message } from "./message"
import type { Model } from "./model"
import { DEFAULT_PRESET } from "./update"
import * as Chart from "@maple/views/charts/chart"
import * as InfraMetricChart from "@maple/views/charts/infra-metric-chart"
import { MountLinkedCursor } from "@maple/views/charts/linked-cursor"
import { correlationStrips, type StripSeries } from "../../kit/correlation-strips"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack } from "@maple/views/ui/stack"
import { selectableRow } from "@maple/views/ui/selectable-row"

type H = HtmlBuilder<Message>

const isInitial = (data: AsyncData.AsyncData<unknown, unknown>) =>
	AsyncData.isIdle(data) || AsyncData.isLoading(data)

const workloadMeta = (h: H, model: Model, serviceName: string, workload: LinkedWorkload | null): Html => {
	if (workload === null) return null
	return hstack(
		h,
		{
			align: "center",
			wrap: true,
			className: "gap-x-4 gap-y-1 pt-1 font-mono text-2xs text-muted-foreground",
		},
		[
			h.a(
				[
					h.Href(
						hrefOf(
							AppRoute.InfraKubernetesWorkload({
								kind: workload.workloadKind,
								workloadName: workload.workloadName,
								search: { namespace: workload.namespace || undefined },
							}),
						),
					),
					h.Class(typographyClass({ hoverTone: "foreground" })),
				],
				[workload.workloadKind, " ", workload.workloadName],
			),
			...(workload.namespace ? [h.span([], ["ns ", workload.namespace])] : []),
			...(workload.clusterName ? [h.span([], ["cluster ", workload.clusterName])] : []),
			h.a(
				[
					h.Href(hrefOf(AppRoute.Service({ serviceName, search: model.search }))),
					h.Class(
						typographyClass({ tone: "primary", className: "hover:underline active:underline" }),
					),
				],
				["Open the service"],
			),
		],
	)
}

const noWorkload = (h: H, serviceName: string): Html =>
	empty(
		h,
		[
			emptyHeader(h, [
				emptyMedia(h, { variant: "icon" }, [icon(h, "GridIcon", { size: 16 })]),
				emptyTitle(h, ["No Kubernetes workload for ", serviceName]),
				emptyDescription(h, [
					"Maple links a service to its pods through the k8s.deployment.name (or statefulset / daemonset) attribute on its spans. Enable the k8sattributes processor in the Helm chart so the collector tags them.",
				]),
			]),
			docsLink(h, "kubernetes"),
		],
		"py-16",
	)

const podsSection = (
	h: H,
	model: Model,
	inputs: PageViewInputs,
	pods: ReadonlyArray<PodRow>,
	totalPods: number,
): Html =>
	h.section(
		[h.Class("space-y-2.5")],
		[
			sectionHeading(h, {
				title: "The pods behind this service",
				hint: "worst first, by peak saturation",
				actions: typography(h, { size: "2xs", tone: "muted", mono: true, numeric: true }, [
					totalPods > pods.length
						? `Top ${pods.length} of ${formatNumber(totalPods)}`
						: countLabel(totalPods, "pod"),
				]),
			}),
			AsyncData.matchData(model.pods.data, {
				onEmpty: () => podTableLoading(h),
				onFailure: (failure) =>
					errorState(h, {
						failure,
						title: "Couldn't load pods",
						onRetry: Message.ClickedRetryPods(),
					}),
				onData: (page) =>
					page.data.length === 0
						? emptyMessage(h, { dashed: true, className: "py-12" }, [
								"No pods reported for this workload in this window",
							])
						: podTable(h, page.data, {
								sortBy: "saturation",
								sortDir: "desc",
								timeSearch: {},
								isWaiting: AsyncData.isRefreshing(model.pods.data),
								referenceTime: model.frame.window?.endTime ?? "",
								nowMs: model.frame.nowMs,
								timeZone: inputs.context.timeZone,
								restarts: Option.none(),
							}),
			}),
		],
	)

const lensBody = (h: H, model: Model, serviceName: string, inputs: PageViewInputs): Html => {
	if (AsyncData.isFailure(model.overview.data))
		return AsyncData.matchData(model.overview.data, {
			onEmpty: () => null,
			onData: () => null,
			onFailure: (failure) =>
				errorState(h, {
					failure,
					title: "Couldn't load this service",
					onRetry: Message.ClickedRetryOverview(),
				}),
		})
	const workload = linkedWorkload(model)
	const points = AsyncData.getOrElse(model.overview.data, () => [])
	const cpuRows = cpuRowsOf(model)
	const pods = AsyncData.getOrElse(model.pods.data, () => null)?.data ?? []
	const totalPods = AsyncData.getOrElse(model.pods.data, () => null)?.totalCount ?? 0
	const worstCpuRows = worstPerBucket(cpuRows)
	const window = model.frame.window
	const verdict = deriveLensVerdict({
		hasWorkload: workload !== null,
		pods,
		totalPods,
		latency: Arr.map(points, (point) => ({
			bucket: point.bucket,
			value: point.p99LatencyMs,
			hasTraffic: point.totalCount > 0,
		})),
		cpuOfLimit: worstCpuRows,
		bucketSeconds: window === null ? 0 : bucketSecondsOf(model, window),
	})
	const evidenceMissing =
		workload !== null && (AsyncData.isFailure(model.pods.data) || AsyncData.isFailure(model.cpu.data))
	const isLoading =
		isInitial(model.overview.data) ||
		isInitial(model.linked.data) ||
		(workload !== null && (isInitial(model.pods.data) || isInitial(model.cpu.data)))
	const isWaiting = AsyncData.isRefreshing(model.overview.data) || AsyncData.isRefreshing(model.cpu.data)
	const strips: ReadonlyArray<StripSeries> = [
		{
			id: "p99",
			label: "p99 latency",
			source: "from spans",
			unit: "milliseconds",
			rows: Arr.map(points, (p) => ({ bucket: p.bucket, attributeValue: "", value: p.p99LatencyMs })),
		},
		{
			id: "cpu",
			label: "CPU of limit",
			source: workload === null ? "no workload" : `worst pod · ${workload.workloadName}`,
			unit: "percent",
			showThreshold: true,
			rows: Arr.map(worstCpuRows, (row) => ({ ...row, attributeValue: "" })),
		},
		{
			id: "throughput",
			label: "Throughput",
			source: "spans per second",
			unit: "rate",
			rows: Arr.map(points, (p) => ({ bucket: p.bucket, attributeValue: "", value: p.throughput })),
		},
	]
	const xDomain = unifiedBucketDomain([Arr.map(points, (p) => p.bucket), Arr.map(cpuRows, (r) => r.bucket)])
	const theme = model.themeColors
	return h.div(
		[h.Class("space-y-6 pb-4")],
		[
			isLoading
				? h.header(
						[h.Class("space-y-3")],
						[
							skeleton(h, "h-9 w-[520px]"),
							skeleton(h, "h-4 w-[420px]"),
							workloadMeta(h, model, serviceName, workload),
						],
					)
				: h.header(
						[h.Class("space-y-3")],
						[
							// The page title names the service; the verdict is this page's first section.
							heading(h, { level: 2, variant: "title" }, [
								evidenceMissing
									? `${serviceName}: evidence incomplete.`
									: lensHeadline(verdict, serviceName),
							]),
							pageDescription(
								h,
								[
									evidenceMissing
										? "The pod list or the CPU series failed to load, so this page can't say whether Kubernetes is involved. The charts below show what did arrive."
										: lensSubhead(verdict),
								],
								"max-w-2xl text-sm",
							),
							...(workload === null ? [] : [workloadMeta(h, model, serviceName, workload)]),
						],
					),
			...(workload === null && !isLoading
				? [noWorkload(h, serviceName)]
				: [
						h.section(
							[h.Class("space-y-2.5")],
							[
								sectionHeading(h, {
									title: "Service signal over infrastructure signal",
									hint: "one cursor, one time axis",
								}),
								isLoading || theme === null || model.chartRuntime._tag === "Loading"
									? chartLoading(h, { variant: "line", height: 360 })
									: correlationStrips(h, {
											strips,
											xDomain,
											isWaiting,
											theme,
											timeZone: inputs.context.timeZone,
											mountCursor: h.OnMount(MountLinkedCursor()),
											chart: (chartId, chartInputs) =>
												h.submodel({
													slotId: chartId,
													model: model.charts[chartId] ?? Chart.init(),
													view: InfraMetricChart.view,
													toParentMessage: (message: Chart.Message) =>
														Message.GotChartMessage({ id: chartId, message }),
													viewInputs: { ...chartInputs, chartId },
												}),
										}),
							],
						),
						podsSection(h, model, inputs, pods, totalPods),
						...(workload === null ? [] : [podDistribution(h, pods, isWaiting)]),
					]),
		],
	)
}

/** Which nodes the service landed on; nothing for one node. */
const podDistribution = (h: H, pods: ReadonlyArray<PodRow>, isWaiting: boolean): Html => {
	const byNode = [
		...Arr.reduce(pods, new Map<string, { count: number; worst: number }>(), (map, pod) => {
			const node = pod.nodeName || "unknown"
			const existing = map.get(node) ?? { count: 0, worst: 0 }
			return map.set(node, {
				count: existing.count + 1,
				worst: Math.max(existing.worst, pod.saturation),
			})
		}).entries(),
	].sort((a, b) => b[1].worst - a[1].worst)
	if (byNode.length <= 1) return null
	return h.section(
		[h.Class(cn("space-y-2.5", refreshingClass(isWaiting))), ...(isWaiting ? [h.AriaBusy(true)] : [])],
		[
			sectionHeading(h, { title: "Spread across nodes" }),
			hstack(
				h,
				{ gap: "2", align: "stretch", wrap: true },
				Arr.map(byNode, ([node, { count, worst }]) =>
					selectableRow(
						h,
						{
							isSelected: false,
							href: hrefOf(AppRoute.InfraKubernetesNode({ nodeName: node, search: {} })),
							className:
								"flex items-center gap-2.5 rounded-md border px-2.5 py-1.5 font-mono text-2xs hover:bg-surface-sunken active:bg-surface-sunken",
							attributes: [h.Key(node)],
						},
						[
							typography(h, { tone: "foreground" }, [node]),
							typography(h, { tone: "muted" }, [countLabel(count, "pod")]),
							typography(h, { tone: "muted", numeric: true }, ["worst ", formatPercent(worst)]),
						],
					),
				),
			),
		],
	)
}

const lensEmpty = (h: H, title: string, description: string, hasDocs: boolean): Html =>
	empty(
		h,
		[
			emptyHeader(h, [
				emptyMedia(h, { variant: "icon" }, [icon(h, "KubernetesIcon", { size: 16 })]),
				emptyTitle(h, [title]),
				emptyDescription(h, [description]),
			]),
			...(hasDocs ? [docsLink(h, "kubernetes")] : []),
		],
		"py-24",
	)

/** The lens with nothing picked yet. */
const pickAService = (h: H, model: Model): Html => {
	const rail = railState(model.rail)
	return !rail.isLoading && rail.services.length === 0
		? lensEmpty(
				h,
				"No linked services",
				"No services are linked to Kubernetes workloads yet. The Helm chart's k8sattributes processor tags spans with their workload.",
				true,
			)
		: lensEmpty(
				h,
				"Pick a service",
				"This view answers one question: whether Kubernetes is why a service got slow. It needs a service to ask it about. The rail is sorted worst-first.",
				false,
			)
}

const toFrame = (message: Frame.Message) => Message.GotFrameMessage({ message })

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) =>
	h.div(
		[h.Class("contents"), h.OnMount(ResolveThemeColors({ tokens: INFRA_CHART_TOKENS }))],
		[
			dashboardPage(
				h,
				{
					title: "Kubernetes",
					description: "One service beside the nodes and pods it runs on, to tell its own faults from the cluster's.",
					titleContent:
						model.serviceName === null
							? undefined
							: detailTitle(h, { kind: ["Service"], title: [model.serviceName] }),
					actions: Frame.controls(
						h,
						model.frame,
						{ search: model.search, defaultPreset: DEFAULT_PRESET },
						toFrame,
					),
					tabs: kubernetesViewTabs(h, "services", model.search),
					filtersLabel: "Services",
					filters: lensRail(h, model.rail, model.serviceName ?? undefined, model.search),
					filtersWidth: "w-72",
				},
				[
					model.serviceName === null
						? pickAService(h, model)
						: lensBody(h, model, model.serviceName, inputs),
				],
			),
		],
	),
)
