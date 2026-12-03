// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The workloads table (Effect UI), as `page/infra/kubernetes/workloads/view-table`. */
import type { Html } from "@effect/ui/html"
import { TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Column, columnClass } from "@maple/views/kit/Column"
import { Skeleton, SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { EmptyValue } from "@maple/views/kit/Values"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Schema } from "effect"
import { restartTone } from "../../../model/infra/kubernetes/pod-restarts"
import type { SortDir, SortState } from "../../../model/kit/table-sort"
import { AppRoute, hrefOf } from "../../../../route"
import {
	ColumnHead,
	DataTable,
	DataTableEmpty,
	headSort,
	ROW_LINK_CLASS,
	SkeletonRows,
} from "../../../kit/DataTable"
import { CaptionedMeter, HostStatusBadge, MetaLine } from "../../../kit/InfraRowParts"
import { formatBytesUsedOfTotal, formatCoresUsedOfLimit, formatShareOfLimit } from "../kit/format"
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

const columns = <M>(
	h: Html.H<M>,
	sort: SortState | null,
	kind: WorkloadKind | undefined,
	onSort?: OnSort<M>,
) => {
	const head = (key: WorkloadSortKey) => (onSort === undefined ? INERT_SORT : headSort(sort, key, onSort))
	return [
		ColumnHead(h, { label: "Workload", sort: head("workloadName"), width: columnClass({ min: "64" }) }),
		ColumnHead(h, { label: kind === "job" ? "Completions" : "Ready", width: "w-28" }),
		ColumnHead(h, { label: "Pods", sort: head("podCount"), align: "right", width: "w-[60px]" }),
		ColumnHead(h, { label: "Restarts", sort: head("restarts"), align: "right", width: "w-36" }),
		ColumnHead(h, {
			label: "CPU peak",
			sort: head("peakCpuLimitPct"),
			align: "right",
			width: "w-36",
			hidden: "hidden md:flex",
		}),
		ColumnHead(h, {
			label: "Memory peak",
			sort: head("peakMemoryLimitPct"),
			align: "right",
			width: "w-36",
			hidden: "hidden lg:flex",
		}),
		ColumnHead(h, { label: "Last seen", sort: head("lastSeen"), align: "right", width: "w-24" }),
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
			),
			Skeleton(h, { className: "h-3 w-28" }),
			Skeleton(h, { className: "h-3 w-[60px]" }),
			Skeleton(h, { className: "h-3 w-36" }),
			Skeleton(h, { className: "hidden h-3 w-36 md:block" }),
			Skeleton(h, { className: "hidden h-3 w-36 lg:block" }),
			Skeleton(h, { className: "h-3 w-24" }),
		]),
	)

/** Ready against desired; a job counts completions and reads its failures. */
const ReplicaCell = <M>(h: Html.H<M>, workload: WorkloadRow, kind: WorkloadKind) => {
	const desired = workload.desiredReplicas
	const ready = workload.readyReplicas
	if (desired === null || ready === null) return EmptyValue(h)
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
	return h.span
		.class(TONE_TEXT[tone])
		.children(
			String(ready),
			" / ",
			String(desired),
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
	onSort: OnSort<M>
	onClearFilters: M
}>

const WorkloadLink = <M>(h: Html.H<M>, wl: WorkloadRow, inputs: WorkloadsTableInputs<M>) =>
	h.a
		.key(`${wl.clusterName}/${wl.namespace}/${wl.workloadName}`)
		.attrs({
			href: hrefOf(
				AppRoute.InfraKubernetesWorkload({
					kind: inputs.kind,
					workloadName: wl.workloadName,
					search: wl.namespace ? { namespace: wl.namespace } : {},
				}),
			),
			class: ROW_LINK_CLASS,
		})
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
				),
				MetaLine(h, [wl.namespace && `ns ${wl.namespace}`, `kind ${inputs.kind}`]),
			),
			h.div.class("w-28 text-xs tabular-nums").children(ReplicaCell(h, wl, inputs.kind)),
			h.div
				.class("w-[60px] text-right text-xs tabular-nums text-foreground-soft")
				.children(wl.podCount.toLocaleString("en-US")),
			h.div
				.class(
					cn(
						"flex w-36 flex-col items-end text-xs tabular-nums",
						TONE_TEXT[restartTone(wl.restarts, wl.lastTerminatedReason)],
					),
				)
				.children(
					h.span.children(wl.restarts.toLocaleString("en-US")),
					wl.restarts > 0 && wl.lastTerminatedReason
						? Typography(h, { size: "2xs", tone: "muted" }).children(wl.lastTerminatedReason)
						: null,
				),
			// The figure reads under the meter, so the peak columns keep their width.
			h.div
				.class("hidden w-36 md:block")
				.children(
					CaptionedMeter(
						h,
						wl.peakCpuLimitPct,
						formatShareOfLimit(wl.peakCpuLimitPct, wl.cpuLimitCores, formatCoresUsedOfLimit),
					),
				),
			h.div
				.class("hidden w-36 lg:block")
				.children(
					CaptionedMeter(
						h,
						wl.peakMemoryLimitPct,
						formatShareOfLimit(
							wl.peakMemoryLimitPct,
							wl.memoryLimitBytes,
							formatBytesUsedOfTotal,
						),
					),
				),
			h.div.class("w-24 text-right").children(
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
