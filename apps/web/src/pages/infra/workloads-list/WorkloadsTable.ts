/** The workloads table (Effect UI), as `page/infra/kubernetes/workloads/view-table`. */
import type { Html } from "effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Column, columnClass } from "@maple/views/kit/Column"
import { Skeleton, SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { EmptyValue } from "@maple/views/kit/Values"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Schema } from "effect"
import { formatRestarts, restartTone } from "../model/kubernetes/pod-restarts"
import type { SortDir, SortState } from "../../../kit/table-sort"
import { AppRoute, hrefOf } from "../../../route"
import {
	ColumnHead,
	DataTable,
	DataTableEmpty,
	headSort,
	DataTableRowLink,
	SkeletonRows,
} from "../../../kit/DataTable"
import { HostStatusBadge, MetaLine, MeterRows } from "../../../kit/InfraRowParts"
import type { TimeSearch } from "../../../kit/view-tabs"
import { formatBytesUsedOfTotal, formatCoresUsedOfLimit, formatShareOfLimit } from "../kit/format"
import {
	FigureLaneSkeletons,
	K8S_LANES,
	MeterLaneHead,
	MeterLaneSkeleton,
	MetersUnderNameSkeleton,
} from "../kit/k8s-lanes"
import { ListRelativeTime } from "../../../kit/RelativeTime"
import type { WorkloadKind, WorkloadRow } from "../../../queries/kubernetes"

export const WorkloadSortKey = Schema.Literals([
	"workloadName",
	"podCount",
	"restarts",
	"peakCpuLimitPct",
	"peakMemoryLimitPct",
	"lastSeen",
])
export type WorkloadSortKey = typeof WorkloadSortKey.Type

type OnSort<M> = (key: WorkloadSortKey) => M

const INERT_SORT = { isActive: false, dir: "desc" } satisfies Readonly<{ isActive: boolean; dir: SortDir }>

/** Ready and Pods take their own lanes once the row holds them too (1060, plus 56 of slack). */
const COUNT_LANE = "hidden @min-[1116px]/page:block"
const COUNT_HEAD = "hidden @min-[1116px]/page:flex"

const columns = <M>(
	h: Html.H<M>,
	sort: SortState | null,
	kind: WorkloadKind | undefined,
	onSort?: OnSort<M>,
) => {
	const head = (key: WorkloadSortKey) => (onSort === undefined ? INERT_SORT : headSort(sort, key, onSort))
	return [
		ColumnHead(h, { label: "Workload", sort: head("workloadName"), width: columnClass({ min: "64" }) }),
		ColumnHead(h, {
			label: kind === "job" ? "Completions" : "Ready",
			width: "w-28",
			hidden: COUNT_HEAD,
		}),
		ColumnHead(h, {
			label: "Pods",
			sort: head("podCount"),
			align: "right",
			width: "w-[60px]",
			hidden: COUNT_HEAD,
		}),
		MeterLaneHead(h, "Peak", [
			ColumnHead(h, { label: "CPU", sort: head("peakCpuLimitPct"), width: "" }),
			ColumnHead(h, { label: "Memory", sort: head("peakMemoryLimitPct"), width: "" }),
		]),
		ColumnHead(h, {
			label: "Restarts",
			sort: head("restarts"),
			align: "right",
			width: "w-24",
			hidden: K8S_LANES.figureHead,
		}),
		ColumnHead(h, {
			label: "Last seen",
			sort: head("lastSeen"),
			align: "right",
			width: "w-24",
			hidden: K8S_LANES.lastSeenHead,
		}),
	]
}

export const WorkloadsTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Workloads" },
		columns<M>(h, null, undefined),
		SkeletonRows(h, 4, () => [
			Column(h, { min: "64" }).children(
				Skeleton(h, { className: "h-4 w-48" }),
				SkeletonLine(h, { width: "32", className: "mt-1.5" }),
				MetersUnderNameSkeleton(h),
			),
			Skeleton(h, { className: cn("h-3 w-28", COUNT_LANE) }),
			Skeleton(h, { className: cn("h-3 w-[60px]", COUNT_LANE) }),
			MeterLaneSkeleton(h),
			...FigureLaneSkeletons(h),
		]),
	)

/** Ready against desired; a job counts completions and reads its failures. `null` when neither was sent. */
const Replicas = <M>(h: Html.H<M>, workload: WorkloadRow, kind: WorkloadKind, noun = "") => {
	const desired = workload.desiredReplicas
	const ready = workload.readyReplicas
	if (desired === null || ready === null) return null
	const tone: Tone =
		kind === "job"
			? workload.failedPods > 0
				? "crit"
				: "neutral"
			: ready === 0 && desired > 0
				? "crit"
				: ready < desired
					? "warn"
					: "neutral"
	return Typography(h, { statusTone: tone, className: "font-sans tabular-nums" }).children(
		`${ready} / ${desired}${noun}`,
		kind === "job" && workload.failedPods > 0 ? ` · ${workload.failedPods} failed` : null,
	)
}

export type WorkloadsTableInputs<M> = Readonly<{
	kind: WorkloadKind
	sort: SortState
	isWaiting: boolean
	referenceTime: string
	nowMs: number
	timeZone: string
	/** The window on screen, carried to the row's page. */
	timeSearch: TimeSearch
	onSort: OnSort<M>
	onClearFilters: M
}>

/** The peak meters with the figures they divide; one markup, placed by width. */
const PeakMeters = <M>(h: Html.H<M>, wl: WorkloadRow) =>
	MeterRows(
		h,
		[
			{
				label: "CPU",
				fraction: wl.peakCpuLimitPct,
				detail: formatShareOfLimit(wl.peakCpuLimitPct, wl.cpuLimitCores, formatCoresUsedOfLimit),
			},
			{
				label: "MEM",
				fraction: wl.peakMemoryLimitPct,
				detail: formatShareOfLimit(
					wl.peakMemoryLimitPct,
					wl.memoryLimitBytes,
					formatBytesUsedOfTotal,
				),
			},
		],
		{ figureLane: true },
	)

const WorkloadLink = <M>(h: Html.H<M>, wl: WorkloadRow, inputs: WorkloadsTableInputs<M>) =>
	DataTableRowLink(
		h,
		hrefOf(
			AppRoute.InfraKubernetesWorkload({
				kind: inputs.kind,
				workloadName: wl.workloadName,
				search: { ...inputs.timeSearch, ...(wl.namespace ? { namespace: wl.namespace } : undefined) },
			}),
		),
	)
		.key(`${wl.clusterName}/${wl.namespace}/${wl.workloadName}`)
		.children(
			Column(h, { min: "64" }).children(
				HStack(h, { gap: "2" }).children(
					TruncatedText(h, {
						text: wl.workloadName,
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
						lastSeen: wl.lastSeen,
						referenceMs: inputs.referenceTime,
					}),
					// A phone has no Restarts lane, so a restarted workload says so beside its name.
					wl.restarts > 0 &&
						Typography(h, {
							size: "2xs",
							weight: "medium",
							statusTone: restartTone(wl.restarts, wl.lastTerminatedReason),
							className: "shrink-0 @min-[456px]/page:hidden",
						}).children(formatRestarts(wl.restarts)),
				),
				MetaLine(h, [wl.namespace && `ns ${wl.namespace}`, `kind ${inputs.kind}`], {
					className: "hidden @min-[1116px]/page:flex",
				}),
				// Without the count lanes, readiness and the pod count lead the line under the name.
				MetaLine(
					h,
					[
						Replicas(h, wl, inputs.kind, inputs.kind === "job" ? " done" : " ready"),
						h.span.class("font-sans tabular-nums").children(countLabel(wl.podCount, "pod")),
						wl.namespace && `ns ${wl.namespace}`,
					],
					{ title: wl.namespace || undefined, className: "@min-[1116px]/page:hidden" },
				),
				h.div.class(K8S_LANES.metersUnderName).children(PeakMeters(h, wl)),
			),
			h.div
				.class(cn("w-28 text-xs tabular-nums", COUNT_LANE))
				.children(Replicas(h, wl, inputs.kind) ?? EmptyValue(h)),
			h.div
				.class(cn("w-[60px] text-right text-xs tabular-nums text-foreground-soft", COUNT_LANE))
				.children(wl.podCount.toLocaleString("en-US")),
			h.div.class(K8S_LANES.meters).children(PeakMeters(h, wl)),
			h.div
				.class(
					cn(
						"text-right text-xs tabular-nums",
						K8S_LANES.figure,
						TONE_TEXT[restartTone(wl.restarts, wl.lastTerminatedReason)],
					),
				)
				.children(
					h.div.children(wl.restarts.toLocaleString("en-US")),
					wl.restarts > 0 && wl.lastTerminatedReason
						? Typography(h, { as: "div", size: "2xs", tone: "muted", truncate: true })
								.attr("title", wl.lastTerminatedReason)
								.children(wl.lastTerminatedReason)
						: null,
				),
			h.div.class(K8S_LANES.lastSeen).children(
				ListRelativeTime(h, {
					value: wl.lastSeen,
					nowMs: inputs.nowMs,
					timeZone: inputs.timeZone,
					mono: true,
					className: typographyClass({ size: "2xs", tone: "muted", className: "cursor-default" }),
				}),
			),
		)

export const WorkloadsTable = <M>(
	h: Html.H<M>,
	workloads: ReadonlyArray<WorkloadRow>,
	inputs: WorkloadsTableInputs<M>,
) =>
	DataTable(
		h,
		{ ariaLabel: "Workloads", isWaiting: inputs.isWaiting },
		columns(h, inputs.sort, inputs.kind, inputs.onSort),
		workloads.length === 0
			? [DataTableEmpty(h, ["No workloads match these filters"], { onClear: inputs.onClearFilters })]
			: Arr.map(workloads, (wl) => WorkloadLink(h, wl, inputs)),
	)
