/** The lens body (Effect UI), as `page/infra/kubernetes/service/view`: the verdict, the strips, the pods. */
import type { Html } from "effect/ui/html"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ChartLoading } from "@maple/views/kit/ChartState"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Heading } from "@maple/views/kit/Heading"
import { PageDescription } from "@maple/views/kit/PageLayout"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { unifiedBucketDomain } from "./bucket-domain"
import { shownTimeSearch } from "../../../kit/view-tabs"
import { deriveLensVerdict, lensHeadline, lensSubhead } from "./service-lens-summary"
import type { SeriesData } from "../../../kit/series"
import { CorrelationStrips, type StripSeries } from "../../../kit/CorrelationStrips"
import { SectionHeading } from "../../../kit/SectionHeading"
import type { InfraWindow } from "../../../queries/infra"
import type { PodsPage, ServicePoint, ServiceWorkload } from "../../../queries/kubernetes"
import { failureOf, valueOf } from "../kit/results"
import { bucketSecondsOf, cpuRowsOf, linkedWorkload, worstPerBucket } from "./derive"
import { isInitial, isRefreshing } from "./Rail"
import {
	DEFAULT_PRESET,
	NoWorkload,
	PodDistribution,
	PodsSection,
	type Search,
	WorkloadMeta,
} from "./view-parts"

type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

export type LensBodyInputs<M> = Readonly<{
	serviceName: string
	search: Search
	timeZone: string
	window: InfraWindow | null
	linked: Read<ReadonlyArray<ServiceWorkload>>
	overview: Read<ReadonlyArray<ServicePoint>>
	cpu: Read<SeriesData>
	pods: Read<PodsPage>
	/** `null` until the chart runtime and the theme colours are both ready. */
	theme: ThemeColors | null
	charts: Readonly<Record<string, Chart.Model>>
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	onRetryOverview: M
	onRetryPods: M
}>

/** The picked service: its verdict over the strips, its pods and the nodes they ran on. */
export const LensBody = <M>(h: Html.H<M>, inputs: LensBodyInputs<M>) => {
	// Without the workload lookup the page would claim there is none.
	const failure = failureOf(inputs.overview) ?? failureOf(inputs.linked)
	if (failure !== null)
		return ErrorState(h, {
			failure,
			title: "Couldn't load this service",
			onRetry: inputs.onRetryOverview,
		})
	const { serviceName } = inputs
	const workload = linkedWorkload(valueOf(inputs.linked) ?? [])
	const points = valueOf(inputs.overview) ?? []
	const cpuRows = cpuRowsOf(valueOf(inputs.cpu)?.rows ?? [])
	const podsPage = valueOf(inputs.pods)
	const pods = podsPage?.data ?? []
	const totalPods = podsPage?.totalCount ?? 0
	const worstCpuRows = worstPerBucket(cpuRows)
	const window = inputs.window?.window ?? null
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
		bucketSeconds: window === null ? 0 : bucketSecondsOf(points, window),
	})
	const evidenceMissing =
		workload !== null && (failureOf(inputs.pods) !== null || failureOf(inputs.cpu) !== null)
	const isLoading =
		isInitial(inputs.overview) ||
		isInitial(inputs.linked) ||
		(workload !== null && (isInitial(inputs.pods) || isInitial(inputs.cpu)))
	const isWaiting = isRefreshing(inputs.overview) || isRefreshing(inputs.cpu)
	const strips: ReadonlyArray<StripSeries<M>> = [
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
	const meta = WorkloadMeta(h, inputs.search, serviceName, workload)
	const header = isLoading
		? h.header
				.class("space-y-3")
				.children(
					Skeleton(h, { className: "h-9 w-[520px]" }),
					Skeleton(h, { className: "h-4 w-[420px]" }),
					meta,
				)
		: h.header.class("space-y-3").children(
				// The page title names the service; the verdict is this page's first section.
				Heading(h, { level: 2, variant: "title" }).children(
					evidenceMissing
						? `${serviceName}: evidence incomplete.`
						: lensHeadline(verdict, serviceName),
				),
				PageDescription(h, "max-w-2xl text-sm").children(
					evidenceMissing
						? "Couldn't load the pod list or the CPU series, so this page can't say whether Kubernetes is involved. The charts below show what did arrive."
						: lensSubhead(verdict),
				),
				meta,
			)
	if (workload === null && !isLoading)
		return h.div.class("space-y-6 pb-4").children(header, NoWorkload(h, serviceName))
	return h.div.class("space-y-6 pb-4").children(
		header,
		h.section.class("space-y-2.5").children(
			SectionHeading(h, {
				title: "Service signal over infrastructure signal",
				hint: "one cursor, one time axis",
			}),
			isLoading || inputs.theme === null
				? ChartLoading(h, { variant: "line", height: 360 })
				: CorrelationStrips(h, {
						strips,
						xDomain,
						isWaiting,
						theme: inputs.theme,
						timeZone: inputs.timeZone,
						charts: inputs.charts,
						onChart: inputs.onChart,
						onLinkedCursor: inputs.onLinkedCursor,
					}),
		),
		PodsSection(
			h,
			{
				timeSearch: shownTimeSearch(inputs.search, DEFAULT_PRESET),
				referenceTime: window?.endTime ?? "",
				nowMs: inputs.window?.nowMs ?? 0,
				timeZone: inputs.timeZone,
				onRetry: inputs.onRetryPods,
			},
			inputs.pods,
		),
		workload === null
			? null
			: PodDistribution(h, pods, isWaiting, shownTimeSearch(inputs.search, DEFAULT_PRESET)),
	)
}
