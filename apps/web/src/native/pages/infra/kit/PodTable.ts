// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The pods table (Effect UI), as `page/infra/kubernetes/pod-table`: shared by the pods list, a
 * node's and a workload's pods, and the worst-case lab.
 */
import type { Html } from "@effect/ui/html"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Column, columnClass } from "@maple/views/kit/Column"
import { LaneLink } from "@maple/views/kit/LaneLink"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Skeleton, SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option } from "effect"
import { formatCores, formatWholePercent } from "../../../../page/infra/kit/format"
import {
	formatRestarts,
	podKey,
	type PodRestartSummary,
	restartTone,
} from "../../../../page/infra/kubernetes/pod-restarts"
import type { SortDir } from "../../../../page/kit/table-sort"
import type { TimeSearch } from "../../../../page/kit/view-tabs"
import { AppRoute, hrefOf } from "../../../../route"
import {
	ColumnHead,
	DataTable,
	DataTableEmpty,
	headSort,
	ROW_LINK_CLASS,
	SkeletonRows,
} from "../../../kit/DataTable"
import { AvgPeak } from "../../../kit/InfraCells"
import { HostStatusBadge, MetaLine, MeterRows } from "../../../kit/InfraRowParts"
import { ListRelativeTime } from "../../../kit/RelativeTime"
import type { PodRow } from "../../../queries/kubernetes"

export type PodSortKey = "saturation" | "cpuUsage" | "cpuLimitPct" | "memoryLimitPct" | "podName" | "lastSeen"
type Sort = Readonly<{ key: string | null; dir: SortDir }> | null

const workloadOf = (pod: PodRow): Readonly<{ kind: string; name: string }> | null => {
	if (pod.deploymentName) return { kind: "deploy", name: pod.deploymentName }
	if (pod.statefulsetName) return { kind: "sts", name: pod.statefulsetName }
	if (pod.daemonsetName) return { kind: "ds", name: pod.daemonsetName }
	if (pod.jobName) return { kind: "job", name: pod.jobName }
	return null
}

const metaTitle = (pod: PodRow, workload: Readonly<{ kind: string; name: string }> | null): string =>
	Arr.join(
		Arr.filter(
			[
				pod.namespace && `ns ${pod.namespace}`,
				workload && `${workload.kind} ${workload.name}`,
				pod.nodeName && `node ${pod.nodeName}`,
				pod.qosClass && `qos ${pod.qosClass}`,
				pod.computeType === "fargate" && "fargate",
			],
			(part): part is string => Boolean(part),
		),
		" · ",
	)

const columns = <M>(h: Html.H<M>, sort: Sort, onSort: ((key: PodSortKey) => M) | undefined) => {
	const head = (key: PodSortKey) =>
		onSort === undefined || sort === null
			? { isActive: sort !== null && sort.key === key, dir: sort?.dir ?? "desc" }
			: headSort(sort, key, onSort)
	return [
		ColumnHead(h, { label: "Pod", sort: head("podName"), width: columnClass({ min: "64" }) }),
		ColumnHead(h, {
			label: "Peak saturation",
			sort: head("saturation"),
			width: "w-44",
			hidden: "hidden md:flex",
		}),
		ColumnHead(h, {
			label: "CPU cores",
			sort: head("cpuUsage"),
			align: "right",
			width: "w-32",
			hidden: "hidden lg:flex",
		}),
		ColumnHead(h, {
			label: "Mem of limit",
			sort: head("memoryLimitPct"),
			align: "right",
			width: "w-32",
			hidden: "hidden lg:flex",
		}),
		ColumnHead(h, { label: "Last seen", sort: head("lastSeen"), align: "right", width: "w-24" }),
	]
}

export const PodTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Pods" },
		columns<M>(h, null, undefined),
		SkeletonRows(h, 6, () => [
			Column(h, { min: "64" }).children(
				Skeleton(h, { className: "h-4 w-48" }),
				Skeleton(h, { className: "mt-1.5 h-3 w-40" }),
			),
			h.div
				.class("hidden w-44 space-y-1.5 md:block")
				.children(Skeleton(h, { className: "h-2.5 w-44" }), Skeleton(h, { className: "h-2.5 w-44" })),
			SkeletonLine(h, { width: "32", visibleFrom: "lg" }),
			SkeletonLine(h, { width: "32", visibleFrom: "lg" }),
			Skeleton(h, { className: "h-3 w-24" }),
		]),
	)

/** Beside the name, only when the pod restarted in the window. */
const RestartMarker = <M>(h: Html.H<M>, summary: PodRestartSummary | undefined) => {
	if (summary === undefined || summary.restarts <= 0) return null
	const label = Arr.join(
		Arr.filter([formatRestarts(summary.restarts), summary.lastTerminatedReason], Boolean),
		" · ",
	)
	return h.span
		.attrs({
			class: cn(
				"shrink-0 text-2xs font-medium",
				TONE_TEXT[restartTone(summary.restarts, summary.lastTerminatedReason)],
			),
			title: `${label} in this window, ${summary.totalRestarts} in total`,
		})
		.children(label)
}

export type PodTableInputs<M> = Readonly<{
	sortBy: PodSortKey
	sortDir: SortDir
	/** Absent for embedded lists: the heads show the server's order but do nothing. */
	onSort?: ((key: PodSortKey) => M) | undefined
	/** The empty table's way out when filters excluded every pod. */
	onClearFilters?: M | undefined
	/** The row open in the peek sheet, by `podKey`. */
	activeKey?: string | undefined
	/** Rows carry `data-peek-key` and plain clicks peek instead of navigating. */
	canPeek?: boolean | undefined
	timeSearch: TimeSearch
	isWaiting: boolean
	referenceTime: string
	nowMs: number
	timeZone: string
	restarts: Option.Option<ReadonlyMap<string, PodRestartSummary>>
}>

const PodLink = <M>(h: Html.H<M>, pod: PodRow, inputs: PodTableInputs<M>) => {
	const workload = workloadOf(pod)
	const key = podKey(pod)
	const isActive = inputs.activeKey === key
	return LaneLink(h, {
		href: hrefOf(
			AppRoute.InfraKubernetesPod({
				podName: pod.podName,
				search: { ...inputs.timeSearch, namespace: pod.namespace || undefined },
			}),
		),
		isSelected: isActive,
		className: ROW_LINK_CLASS,
	})
		.key(key)
		.attrs({
			"data-active": isActive ? "true" : undefined,
			"data-peek-key": inputs.canPeek === true ? key : undefined,
		})
		.children(
			Column(h, { min: "64" }).children(
				HStack(h, { gap: "2" }).children(
					MiddleTruncate(h, {
						text: pod.podName,
						tail: 12,
						mono: true,
						className: typographyClass({
							size: "xs",
							tone: "foreground",
							weight: "medium",
							className: "group-hover:text-primary",
						}),
					}),
					HostStatusBadge(h, {
						quiet: true,
						lastSeen: pod.lastSeen,
						referenceMs: inputs.referenceTime,
					}),
					RestartMarker(
						h,
						Option.getOrUndefined(Option.map(inputs.restarts, (map) => map.get(key))),
					),
				),
				MetaLine(
					h,
					[
						pod.namespace && `ns ${pod.namespace}`,
						workload && `${workload.kind} ${workload.name}`,
						pod.nodeName && `node ${pod.nodeName}`,
						pod.qosClass && `qos ${pod.qosClass}`,
						pod.computeType === "fargate" && h.span.class(TONE_TEXT.warn).children("fargate"),
					],
					{ title: metaTitle(pod, workload) },
				),
			),
			Column(h, { width: "44", from: "md" }).children(
				MeterRows(h, [
					{ label: "CPU", fraction: pod.cpuLimitPctPeak },
					{ label: "MEM", fraction: pod.memoryLimitPctPeak },
				]),
			),
			h.div
				.class("hidden w-32 text-right lg:block")
				.children(AvgPeak(h, { avg: pod.cpuUsage, peak: pod.cpuUsagePeak, format: formatCores })),
			h.div.class("hidden w-32 text-right lg:block").children(
				AvgPeak(h, {
					avg: pod.memoryLimitPct,
					peak: pod.memoryLimitPctPeak,
					format: formatWholePercent,
				}),
			),
			h.div.class("w-24 text-right").children(
				ListRelativeTime(h, {
					value: pod.lastSeen,
					nowMs: inputs.nowMs,
					timeZone: inputs.timeZone,
					mono: true,
					className: typographyClass({ size: "2xs", tone: "muted", className: "cursor-default" }),
				}),
			),
		)
}

export const PodTable = <M>(h: Html.H<M>, pods: ReadonlyArray<PodRow>, inputs: PodTableInputs<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Pods", isWaiting: inputs.isWaiting },
		columns(h, { key: inputs.sortBy, dir: inputs.sortDir }, inputs.onSort),
		pods.length === 0
			? [DataTableEmpty(h, ["No pods match these filters"], { onClear: inputs.onClearFilters })]
			: Arr.map(pods, (pod) => PodLink(h, pod, inputs)),
	)
