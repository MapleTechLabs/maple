/** The hosts table (Effect UI), as `page/infra/hosts/list/view-table`: name, usage, load and last seen. */
import type { Html } from "effect/ui/html"
import { formatLoad } from "@maple/ui/lib/format"
import { Column, columnClass } from "@maple/views/kit/Column"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Skeleton, SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr } from "effect"
import type { HostSortKey } from "./derive"
import type { SortDir, SortState } from "../../../kit/table-sort"
import type { TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import {
	ColumnHead,
	DataTable,
	DataTableEmpty,
	headSort,
	DataTableRowLink,
	SkeletonRows,
} from "../../../kit/DataTable"
import { ListRelativeTime } from "../../../kit/RelativeTime"
import type { HostRow } from "../../../queries/infra"
import { HostStatusBadge, MetaLine, MeterRows, PlatformLabel } from "../../../kit/InfraRowParts"
import { formatBusyCores, formatBytesUsedOfTotal } from "../kit/format"

type OnSort<M> = (key: HostSortKey) => M

const INERT_SORT = { isActive: false, dir: "desc" } satisfies Readonly<{ isActive: boolean; dir: SortDir }>

/** Interactive with `sort`, inert for the skeleton. */
const columns = <M>(h: Html.H<M>, sort: SortState | null, onSort?: OnSort<M>) => {
	const sortOf = (key: HostSortKey) => (onSort === undefined ? INERT_SORT : headSort(sort, key, onSort))
	return [
		ColumnHead(h, { label: "Host", sort: sortOf("hostName"), width: columnClass({ min: "64" }) }),
		// Lanes key on the page column, which the sidebar narrows: each shows once the table holds it
		// (row padding 32 + host 256 + 16 per gap + the lanes before it) plus 56 of slack for the page
		// gutter and a classic scrollbar. Usage needs 744, Load 840. Without the Usage lane the meters
		// read under the name.
		ColumnHead(h, { label: "Usage", width: "w-82", hidden: "hidden @min-[800px]/page:flex" }),
		ColumnHead(h, {
			label: "Load 15m",
			sort: sortOf("load15"),
			align: "right",
			width: "w-20",
			hidden: "hidden @min-[896px]/page:flex",
		}),
		// A phone shows the status badge, not the age (needs 400).
		ColumnHead(h, {
			label: "Last seen",
			sort: sortOf("lastSeen"),
			align: "right",
			width: "w-24",
			hidden: "hidden @min-[456px]/page:flex",
		}),
	]
}

export const HostsTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Hosts" },
		columns<M>(h, null),
		SkeletonRows(h, 6, () => [
			Column(h, { min: "64" }).children(
				Skeleton(h, { className: "h-4 w-40" }),
				SkeletonLine(h, { width: "32", className: "mt-1.5" }),
				Skeleton(h, { className: "mt-2 h-9 w-48 @min-[800px]/page:hidden" }),
			),
			Skeleton(h, { className: "hidden h-9 w-82 @min-[800px]/page:block" }),
			Skeleton(h, { className: "ml-auto hidden h-3 w-20 @min-[896px]/page:block" }),
			Skeleton(h, { className: "hidden h-3 w-24 @min-[456px]/page:block" }),
		]),
	)

export type HostsTableInputs<M> = Readonly<{
	nowMs: number
	/** The window's end: a host still reporting then is not "ended" in a past window. */
	referenceTime: string
	timeZone: string
	timeSearch: TimeSearch
	isWaiting: boolean
	sort: SortState
	onSort: OnSort<M>
	/** The empty table's way out when the search excluded every host. */
	onClearFilters?: M | undefined
}>

/** The three meters with their figures; one markup, placed by width (see `HostLink`). */
const UsageMeters = <M>(h: Html.H<M>, host: HostRow) =>
	MeterRows(
		h,
		[
			{ label: "CPU", fraction: host.cpuPct, detail: formatBusyCores(host.cpuPct, host.cpuCores) },
			{
				label: "MEM",
				fraction: host.memoryPct,
				detail: formatBytesUsedOfTotal(host.memoryUsedBytes, host.memoryTotalBytes),
			},
			{
				label: "DSK",
				fraction: host.diskPct,
				detail: formatBytesUsedOfTotal(host.diskUsedBytes, host.diskTotalBytes),
			},
		],
		// A host that sent no figures keeps the lane, so its bars line up with its neighbours'.
		{ figureLane: true },
	)

const HostLink = <M>(
	h: Html.H<M>,
	host: HostRow,
	nowMs: number,
	referenceTime: string,
	timeZone: string,
	startTime: string | undefined,
	endTime: string | undefined,
	timePreset: string | undefined,
) =>
	DataTableRowLink(
		h,
		hrefOf(
			AppRoute.InfraHost({
				hostName: host.hostName,
				search: { startTime, endTime, timePreset },
			}),
		),
	)
		.key(host.hostName)
		.children(
			Column(h, { min: "64" }).children(
				HStack(h, { gap: "2" }).children(
					MiddleTruncate(h, {
						text: host.hostName,
						tail: 12,
						mono: true,
						className: typographyClass({
							size: "xs",
							tone: "foreground",
							weight: "medium",
							className: "group-hover:text-primary",
						}),
					}),
					HostStatusBadge(h, { quiet: true, lastSeen: host.lastSeen, referenceMs: referenceTime }),
				),
				MetaLine(h, [
					host.osType !== "" && PlatformLabel(h, "os", host.osType),
					host.hostArch !== "" && PlatformLabel(h, "arch", host.hostArch),
					host.cloudProvider !== "" && PlatformLabel(h, "cloud", host.cloudProvider),
				]),
				// The phone's copy: the same meters under the name, where the lane cannot reach.
				h.div.class("mt-2 @min-[800px]/page:hidden").children(UsageMeters(h, host)),
			),
			h.div.class("hidden w-82 @min-[800px]/page:block").children(UsageMeters(h, host)),
			h.div
				.class(
					"hidden w-20 text-right text-xs tabular-nums text-foreground-soft @min-[896px]/page:block",
				)
				.children(formatLoad(host.load15)),
			h.div.class("hidden w-24 text-right @min-[456px]/page:block").children(
				ListRelativeTime(h, {
					value: host.lastSeen,
					nowMs,
					timeZone,
					mono: true,
					className: typographyClass({ size: "2xs", tone: "muted", className: "cursor-default" }),
				}),
			),
		)

export const HostsTable = <M>(h: Html.H<M>, hosts: ReadonlyArray<HostRow>, inputs: HostsTableInputs<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Hosts", isWaiting: inputs.isWaiting },
		columns(h, inputs.sort, inputs.onSort),
		hosts.length === 0
			? [DataTableEmpty(h, ["No hosts match these filters"], { onClear: inputs.onClearFilters })]
			: // Rows are `h.lazy` on plain values: a search or sort reuses every row it keeps.
				Arr.map(hosts, (host) =>
					h.lazy(
						HostLink<M>,
						host,
						inputs.nowMs,
						inputs.referenceTime,
						inputs.timeZone,
						inputs.timeSearch.startTime,
						inputs.timeSearch.endTime,
						inputs.timeSearch.timePreset,
					),
				),
	)
