/** The containers table (Effect UI), as `page/infra/containers/list/view-table`. */
import type { Html } from "effect/ui/html"
import { Column, columnClass } from "@maple/views/kit/Column"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr } from "effect"
import { formatBytesUsedOfTotal, formatWholePercent } from "../kit/format"
import type { SortDir } from "../../../kit/table-sort"
import { AppRoute, hrefOf } from "../../../route"
import {
	ColumnHead,
	DataTable,
	DataTableEmpty,
	headSort,
	DataTableRowLink,
	SkeletonRows,
} from "../../../kit/DataTable"
import { AvgPeakColumn, FLEET_LANES, LaneSkeletons, RowMetaSkeleton } from "../../../kit/InfraCells"
import { HostStatusBadge, MetaLine, MeterRows } from "../../../kit/InfraRowParts"
import type { TimeSearch } from "../../../kit/view-tabs"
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
			width: "w-82",
			hidden: FLEET_LANES.metersHead,
		}),
		ColumnHead(h, {
			label: "CPU",
			sort: head("cpuPct"),
			align: "right",
			width: "w-32",
			hidden: FLEET_LANES.firstHead,
		}),
		ColumnHead(h, {
			label: "Mem of limit",
			sort: head("memoryPct"),
			align: "right",
			width: "w-32",
			hidden: FLEET_LANES.secondHead,
		}),
		ColumnHead(h, {
			label: "Last seen",
			sort: head("lastSeen"),
			align: "right",
			width: "w-24",
			hidden: FLEET_LANES.lastSeenHead,
		}),
	]
}

export const ContainersTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Containers" },
		columns<M>(h, null),
		SkeletonRows(h, 6, () => [
			Column(h, { min: "64" }).children(Skeleton(h, { className: "h-4 w-48" }), ...RowMetaSkeleton(h)),
			...LaneSkeletons(h),
		]),
	)

export type ContainersTableInputs<M> = Readonly<{
	sortBy: ContainerSortKey
	sortDir: SortDir
	isWaiting: boolean
	referenceTime: string
	nowMs: number
	timeZone: string
	/** The window on screen, carried to the container. */
	timeSearch: TimeSearch
	onSort: (key: ContainerSortKey) => M
	onClearFilters: M
}>

/**
 * The peak meters; memory carries the bytes its percent divides (usage of the limit, or of the host's
 * memory when none is set). CPU has no figure: docker's CPU percent is not a share of a core count.
 */
const SaturationMeters = <M>(h: Html.H<M>, container: ContainerRow) =>
	MeterRows(
		h,
		[
			{ label: "CPU", fraction: container.cpuPctPeak },
			{
				label: "MEM",
				fraction: container.memoryPctPeak,
				detail: formatBytesUsedOfTotal(container.memoryBytesPeak, container.memoryLimitBytes),
			},
		],
		{ figureLane: true },
	)

const ContainerLink = <M>(h: Html.H<M>, container: ContainerRow, inputs: ContainersTableInputs<M>) =>
	DataTableRowLink(
		h,
		hrefOf(
			AppRoute.InfraContainer({
				containerName: container.containerName,
				search: {
					...inputs.timeSearch,
					...(container.hostName ? { host: container.hostName } : undefined),
				},
			}),
		),
	)
		.key(`${container.hostName}/${container.containerName}`)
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
				h.div.class(FLEET_LANES.metersUnderName).children(SaturationMeters(h, container)),
			),
			h.div.class(FLEET_LANES.meters).children(SaturationMeters(h, container)),
			AvgPeakColumn(
				h,
				{ avg: container.cpuPct, peak: container.cpuPctPeak, format: formatWholePercent },
				"first",
			),
			AvgPeakColumn(
				h,
				{ avg: container.memoryPct, peak: container.memoryPctPeak, format: formatWholePercent },
				"second",
			),
			h.div.class(FLEET_LANES.lastSeen).children(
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
