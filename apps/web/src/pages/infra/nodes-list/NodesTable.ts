/** The nodes table (Effect UI), as `page/infra/kubernetes/nodes/view-table`: capacity, uptime, last seen. */
import type { Html } from "effect/ui/html"
import { formatUptime } from "@maple/ui/lib/format"
import { Column, columnClass } from "@maple/views/kit/Column"
import { Skeleton, SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Schema } from "effect"
import { capacityFraction, formatBytesOfAllocatable, formatCoresOfAllocatable } from "../kit/format"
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
import {
	FigureLaneSkeletons,
	K8S_LANES,
	MeterLaneHead,
	MeterLaneSkeleton,
	MetersUnderNameSkeleton,
} from "../kit/k8s-lanes"
import { ListRelativeTime } from "../../../kit/RelativeTime"
import type { NodeRow } from "../../../queries/kubernetes"

export const NodeSortKey = Schema.Literals([
	"nodeName",
	"cpuUtilization",
	"memoryUtilization",
	"uptime",
	"lastSeen",
])
export type NodeSortKey = typeof NodeSortKey.Type

type OnSort<M> = (key: NodeSortKey) => M

const INERT_SORT = { isActive: false, dir: "desc" } satisfies Readonly<{ isActive: boolean; dir: SortDir }>

/** Interactive with `onSort`, inert for the skeleton. */
const columns = <M>(h: Html.H<M>, sort: SortState | null, onSort?: OnSort<M>) => {
	const sortOf = (key: NodeSortKey) => (onSort === undefined ? INERT_SORT : headSort(sort, key, onSort))
	return [
		ColumnHead(h, { label: "Node", sort: sortOf("nodeName"), width: columnClass({ min: "64" }) }),
		MeterLaneHead(h, "Of allocatable", [
			ColumnHead(h, { label: "CPU", sort: sortOf("cpuUtilization"), width: "" }),
			ColumnHead(h, { label: "Memory", sort: sortOf("memoryUtilization"), width: "" }),
		]),
		ColumnHead(h, {
			label: "Uptime",
			sort: sortOf("uptime"),
			align: "right",
			width: "w-24",
			hidden: K8S_LANES.figureHead,
		}),
		ColumnHead(h, {
			label: "Last seen",
			sort: sortOf("lastSeen"),
			align: "right",
			width: "w-24",
			hidden: K8S_LANES.lastSeenHead,
		}),
	]
}

export const NodesTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Nodes" },
		columns<M>(h, null),
		SkeletonRows(h, 4, () => [
			Column(h, { min: "64" }).children(
				Skeleton(h, { className: "h-4 w-48" }),
				SkeletonLine(h, { width: "32", className: "mt-1.5" }),
				MetersUnderNameSkeleton(h),
			),
			MeterLaneSkeleton(h),
			...FigureLaneSkeletons(h),
		]),
	)

export type NodesTableInputs<M> = Readonly<{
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

/** CPU and memory of what the node can allocate, with their figures; one markup, placed by width. */
const CapacityMeters = <M>(h: Html.H<M>, node: NodeRow) =>
	MeterRows(
		h,
		[
			{
				label: "CPU",
				fraction: capacityFraction(node.cpuUtilization, node.cpuAllocatable),
				detail: formatCoresOfAllocatable(node.cpuUsage, node.cpuAllocatable),
			},
			{
				label: "MEM",
				fraction: capacityFraction(node.memoryUtilization, node.memoryAllocatable),
				detail: formatBytesOfAllocatable(node.memoryUsage, node.memoryAllocatable),
			},
		],
		{ figureLane: true },
	)

const NodeLink = <M>(h: Html.H<M>, node: NodeRow, inputs: NodesTableInputs<M>) =>
	DataTableRowLink(
		h,
		hrefOf(
			AppRoute.InfraKubernetesNode({
				nodeName: node.nodeName,
				search: { ...inputs.timeSearch, cluster: node.clusterName },
			}),
		),
	)
		.key(`${node.clusterName}/${node.nodeName}`)
		.children(
			Column(h, { min: "64" }).children(
				HStack(h, { gap: "2" }).children(
					TruncatedText(h, {
						text: node.nodeName,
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
						lastSeen: node.lastSeen,
						referenceMs: inputs.referenceTime,
					}),
				),
				MetaLine(h, [
					node.clusterName && `cluster ${node.clusterName}`,
					node.kubeletVersion && `kubelet ${node.kubeletVersion}`,
				]),
				h.div.class(K8S_LANES.metersUnderName).children(CapacityMeters(h, node)),
			),
			h.div.class(K8S_LANES.meters).children(CapacityMeters(h, node)),
			h.div
				.class(
					typographyClass({
						size: "xs",
						tone: "soft",
						numeric: true,
						align: "right",
						className: K8S_LANES.figure,
					}),
				)
				.children(formatUptime(node.uptime)),
			h.div.class(K8S_LANES.lastSeen).children(
				ListRelativeTime(h, {
					value: node.lastSeen,
					nowMs: inputs.nowMs,
					timeZone: inputs.timeZone,
					mono: true,
					className: typographyClass({ size: "2xs", tone: "muted", className: "cursor-default" }),
				}),
			),
		)

export const NodesTable = <M>(h: Html.H<M>, nodes: ReadonlyArray<NodeRow>, inputs: NodesTableInputs<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Nodes", isWaiting: inputs.isWaiting },
		columns(h, inputs.sort, inputs.onSort),
		nodes.length === 0
			? [DataTableEmpty(h, ["No nodes match these filters"], { onClear: inputs.onClearFilters })]
			: Arr.map(nodes, (node) => NodeLink(h, node, inputs)),
	)
