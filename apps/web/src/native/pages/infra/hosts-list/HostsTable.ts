// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The hosts table (Effect UI), as `page/infra/hosts/list/view-table`: name, usage, load and last seen. */
import type { Html } from "@effect/ui/html"
import { formatLoad } from "@maple/ui/lib/format"
import { Column, columnClass } from "@maple/views/kit/Column"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Skeleton, SkeletonLine } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import type { HostSortKey } from "./derive"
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
import { ListRelativeTime } from "../../../kit/RelativeTime"
import type { HostRow } from "../../../queries/infra"
import { HostStatusBadge, MetaLine, MeterRows, PlatformLabel } from "../../../kit/InfraRowParts"

type OnSort<M> = (key: HostSortKey) => M

const INERT_SORT = { isActive: false, dir: "desc" } satisfies Readonly<{ isActive: boolean; dir: SortDir }>

/** Interactive with `sort`, inert for the skeleton. */
const columns = <M>(h: Html.H<M>, sort: SortState | null, onSort?: OnSort<M>) => {
	const sortOf = (key: HostSortKey) => (onSort === undefined ? INERT_SORT : headSort(sort, key, onSort))
	return [
		ColumnHead(h, { label: "Host", sort: sortOf("hostName"), width: columnClass({ min: "64" }) }),
		ColumnHead(h, { label: "Usage", width: "w-52" }),
		ColumnHead(h, {
			label: "Load 15m",
			sort: sortOf("load15"),
			align: "right",
			width: "w-20",
			hidden: "hidden lg:flex",
		}),
		ColumnHead(h, { label: "Last seen", sort: sortOf("lastSeen"), align: "right", width: "w-24" }),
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
			),
			Skeleton(h, { className: "h-9 w-52" }),
			Skeleton(h, { className: "ml-auto hidden h-3 w-20 lg:block" }),
			Skeleton(h, { className: "h-3 w-24" }),
		]),
	)

export type HostsTableInputs<M> = Readonly<{
	nowMs: number
	timeZone: string
	isWaiting: boolean
	sort: SortState
	onSort: OnSort<M>
	/** The empty table's way out when the search excluded every host. */
	onClearFilters?: M | undefined
}>

const HostLink = <M>(h: Html.H<M>, host: HostRow, nowMs: number, timeZone: string) =>
	h.a
		.key(host.hostName)
		.attrs({
			href: hrefOf(AppRoute.InfraHost({ hostName: host.hostName, search: {} })),
			class: ROW_LINK_CLASS,
		})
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
					HostStatusBadge(h, { quiet: true, lastSeen: host.lastSeen, referenceMs: nowMs }),
				),
				MetaLine(h, [
					host.osType !== "" && PlatformLabel(h, "os", host.osType),
					host.hostArch !== "" && PlatformLabel(h, "arch", host.hostArch),
					host.cloudProvider !== "" && PlatformLabel(h, "cloud", host.cloudProvider),
				]),
			),
			h.div.class("w-52").children(
				MeterRows(h, [
					{ label: "CPU", fraction: host.cpuPct },
					{ label: "MEM", fraction: host.memoryPct },
					{ label: "DSK", fraction: host.diskPct },
				]),
			),
			h.div
				.class("hidden w-20 text-right text-xs tabular-nums text-foreground-soft lg:block")
				.children(formatLoad(host.load15)),
			h.div.class("w-24 text-right").children(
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
				Arr.map(hosts, (host) => h.lazy(HostLink<M>, host, inputs.nowMs, inputs.timeZone)),
	)
