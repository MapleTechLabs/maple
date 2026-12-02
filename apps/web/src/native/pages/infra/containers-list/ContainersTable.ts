// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The containers table (Effect UI), as `page/infra/containers/list/view-table`. */
import type { Html } from "@effect/ui/html"
import { Column, columnClass } from "@maple/views/kit/Column"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Skeleton, SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { formatWholePercent } from "../../../../page/infra/kit/format"
import type { SortDir } from "../../../../page/kit/table-sort"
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
import type { ContainerRow } from "../../../queries/infra"
import type { ContainerSortKey } from "./derive"

type Sort = Readonly<{ key: string | null; dir: SortDir }> | null

const INERT_SORT = { isActive: false, dir: "desc" } satisfies Readonly<{ isActive: boolean; dir: SortDir }>

/** Interactive with `onSort`, inert for the skeleton. */
const columns = <M>(h: Html.H<M>, sort: Sort, onSort?: (key: ContainerSortKey) => M) => {
	const head = (key: ContainerSortKey) => (onSort === undefined ? INERT_SORT : headSort(sort, key, onSort))
	return [
		ColumnHead(h, { label: "Container", sort: head("containerName"), width: columnClass({ min: "64" }) }),
		ColumnHead(h, {
			label: "Peak saturation",
			sort: head("saturation"),
			width: "w-44",
			hidden: "hidden md:flex",
		}),
		ColumnHead(h, {
			label: "CPU",
			sort: head("cpuPct"),
			align: "right",
			width: "w-32",
			hidden: "hidden lg:flex",
		}),
		ColumnHead(h, {
			label: "Mem of limit",
			sort: head("memoryPct"),
			align: "right",
			width: "w-32",
			hidden: "hidden lg:flex",
		}),
		ColumnHead(h, { label: "Last seen", sort: head("lastSeen"), align: "right", width: "w-24" }),
	]
}

export const ContainersTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Containers" },
		columns<M>(h, null),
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

export type ContainersTableInputs<M> = Readonly<{
	sortBy: ContainerSortKey
	sortDir: SortDir
	isWaiting: boolean
	referenceTime: string
	nowMs: number
	timeZone: string
	onSort: (key: ContainerSortKey) => M
	onClearFilters: M
}>

const ContainerLink = <M>(h: Html.H<M>, container: ContainerRow, inputs: ContainersTableInputs<M>) =>
	h.a
		.key(`${container.hostName}/${container.containerName}`)
		.attrs({
			href: hrefOf(
				AppRoute.InfraContainer({
					containerName: container.containerName,
					search: container.hostName ? { host: container.hostName } : {},
				}),
			),
			class: ROW_LINK_CLASS,
		})
		.children(
			Column(h, { min: "64" }).children(
				HStack(h, { gap: "2" }).children(
					MiddleTruncate(h, {
						text: container.containerName,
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
						lastSeen: container.lastSeen,
						referenceMs: inputs.referenceTime,
					}),
				),
				MetaLine(h, [
					container.hostName && `host ${container.hostName}`,
					container.composeProject && `compose ${container.composeProject}`,
					container.imageName && `image ${container.imageName}`,
				]),
			),
			Column(h, { width: "44", from: "md" }).children(
				MeterRows(h, [
					{ label: "CPU", fraction: container.cpuPctPeak },
					{ label: "MEM", fraction: container.memoryPctPeak },
				]),
			),
			h.div.class("hidden w-32 text-right lg:block").children(
				AvgPeak(h, {
					avg: container.cpuPct,
					peak: container.cpuPctPeak,
					format: formatWholePercent,
				}),
			),
			h.div.class("hidden w-32 text-right lg:block").children(
				AvgPeak(h, {
					avg: container.memoryPct,
					peak: container.memoryPctPeak,
					format: formatWholePercent,
				}),
			),
			h.div.class("w-24 text-right").children(
				ListRelativeTime(h, {
					value: container.lastSeen,
					nowMs: inputs.nowMs,
					timeZone: inputs.timeZone,
					mono: true,
					className: typographyClass({ size: "2xs", tone: "muted", className: "cursor-default" }),
				}),
			),
		)

export const ContainersTable = <M>(
	h: Html.H<M>,
	containers: ReadonlyArray<ContainerRow>,
	inputs: ContainersTableInputs<M>,
) =>
	DataTable(
		h,
		{ ariaLabel: "Containers", isWaiting: inputs.isWaiting },
		columns(h, { key: inputs.sortBy, dir: inputs.sortDir }, inputs.onSort),
		containers.length === 0
			? [DataTableEmpty(h, ["No containers match these filters"], { onClear: inputs.onClearFilters })]
			: Arr.map(containers, (container) => ContainerLink(h, container, inputs)),
	)
