// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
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
import { CaptionedMeter, HostStatusBadge, MetaLine } from "../../../kit/InfraRowParts"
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
		ColumnHead(h, {
			label: "CPU / allocatable",
			sort: sortOf("cpuUtilization"),
			width: "w-44",
			hidden: "hidden md:flex",
		}),
		ColumnHead(h, {
			label: "Memory / allocatable",
			sort: sortOf("memoryUtilization"),
			width: "w-44",
			hidden: "hidden lg:flex",
		}),
		ColumnHead(h, {
			label: "Uptime",
			sort: sortOf("uptime"),
			align: "right",
			width: "w-24",
			hidden: "hidden md:flex",
		}),
		ColumnHead(h, { label: "Last seen", sort: sortOf("lastSeen"), align: "right", width: "w-24" }),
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
			),
			Skeleton(h, { className: "hidden h-3 w-44 md:block" }),
			Skeleton(h, { className: "hidden h-3 w-44 lg:block" }),
			Skeleton(h, { className: "hidden h-3 w-24 md:block" }),
			Skeleton(h, { className: "h-3 w-24" }),
		]),
	)

export type NodesTableInputs<M> = Readonly<{
	sort: SortState
	isWaiting: boolean
	referenceTime: string
	nowMs: number
	timeZone: string
	onSort: OnSort<M>
	onClearFilters: M
}>

const nodeLinkSearch = (nodes: ReadonlyArray<NodeRow>, node: NodeRow) => {
	if (node.clusterName) return { cluster: node.clusterName }
	// Distinguish an untagged node from a same-named node that carries a cluster.
	const collidesWithClustered = Arr.some(
		nodes,
		(other) => other.nodeName === node.nodeName && other.clusterName !== "",
	)
	return collidesWithClustered ? { cluster: "" } : {}
}

const NodeLink = <M>(
	h: Html.H<M>,
	node: NodeRow,
	nodes: ReadonlyArray<NodeRow>,
	inputs: NodesTableInputs<M>,
) =>
	DataTableRowLink(
		h,
		hrefOf(
			AppRoute.InfraKubernetesNode({ nodeName: node.nodeName, search: nodeLinkSearch(nodes, node) }),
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
			),
			Column(h, { width: "44", from: "md" }).children(
				CaptionedMeter(
					h,
					capacityFraction(node.cpuUtilization, node.cpuAllocatable),
					formatCoresOfAllocatable(node.cpuUsage, node.cpuAllocatable),
				),
			),
			h.div
				.class("hidden w-44 lg:block")
				.children(
					CaptionedMeter(
						h,
						capacityFraction(node.memoryUtilization, node.memoryAllocatable),
						formatBytesOfAllocatable(node.memoryUsage, node.memoryAllocatable),
					),
				),
			h.div
				.class("hidden w-24 text-right text-xs tabular-nums text-foreground-soft md:block")
				.children(formatUptime(node.uptime)),
			h.div.class("w-24 text-right").children(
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
			: Arr.map(nodes, (node) => NodeLink(h, node, nodes, inputs)),
	)
