// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Railway services table (Effect UI), as `railway/list/view-table`: rows under their environment. */
import type { Html } from "@effect/ui/html"
import type { RailwayEnvironmentStatus } from "@maple/domain/http"
import { formatBytes, pluralize } from "@maple/ui/lib/format"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import type { TooltipParts } from "@maple/views/kit/Tooltip"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import {
	formatVcpu,
	groupedRows,
	type RailwayRowView,
	type RailwaySync,
	rowKey,
} from "../../../../page/infra-integrations/railway/list/derive"
import type { SortKey } from "../../../../page/infra-integrations/railway/list/model"
import type { RailwayServiceRow } from "../../../../page/infra-integrations/railway/model"
import type { Sort } from "../../../../page/kit/table-sort"
import { AppRoute, hrefOf } from "../../../../route"
import { ColumnHead, DataTable, ROW_LINK_CLASS, SkeletonRows } from "../../../kit/DataTable"
import { AvgPeak } from "../../../kit/InfraCells"
import { MeterRows } from "../../../kit/InfraRowParts"
import { RelativeTime } from "../../../kit/RelativeTime"

export type Clock = Readonly<{ nowMs: number; timeZone: string }>

const COLUMNS: ReadonlyArray<{
	label: string
	key: SortKey
	width: string
	align?: "right"
	hidden?: string
	limitsOnly?: boolean
}> = [
	{ label: "Service", key: "displayName", width: "w-0 flex-1 min-w-60" },
	{ label: "Memory", key: "memoryMax", width: "w-36", align: "right" },
	{ label: "vCPU", key: "cpuMax", width: "w-36", align: "right" },
	{ label: "Of limit", key: "peakOfLimit", width: "w-40", hidden: "hidden lg:flex", limitsOnly: true },
	{ label: "Replicas", key: "replicas", width: "w-20", align: "right" },
	{ label: "Last seen", key: "lastSeen", width: "w-24", align: "right" },
]

const columns = <M>(
	h: Html.H<M>,
	showLimits: boolean,
	sort: Sort<SortKey> | undefined,
	onSort?: (key: SortKey) => M,
) =>
	Arr.map(
		Arr.filter(COLUMNS, (column) => showLimits || column.limitsOnly !== true),
		(column) =>
			ColumnHead(h, {
				label: column.label,
				width: column.width,
				align: column.align,
				hidden: column.hidden,
				sort:
					sort === undefined || onSort === undefined
						? { isActive: false, dir: "desc" }
						: { onSort: onSort(column.key), isActive: sort.key === column.key, dir: sort.dir },
			}),
	)

export const RailwayTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Railway services" },
		columns<M>(h, false, undefined),
		SkeletonRows(h, 5, () => [
			h.div.class("w-0 min-w-60 flex-1").children(Skeleton(h, { className: "h-4 w-36" })),
			Skeleton(h, { className: "ml-auto h-3 w-36" }),
			Skeleton(h, { className: "ml-auto h-3 w-36" }),
			Skeleton(h, { className: "ml-auto h-3 w-20" }),
			Skeleton(h, { className: "h-3 w-24" }),
		]),
	)

const SyncNote = <M>(h: Html.H<M>, sync: RailwaySync, clock: Clock) => {
	switch (sync.kind) {
		case "synced":
			return RelativeTime(h, { value: sync.at, ...clock, prefix: "synced" })
		case "pending":
			return h.span.children("waiting on the first sync")
		case "unknown":
			return h.span.children("no longer polled")
		case "paused":
			return sync.lastSyncedAt === null
				? Typography(h, { tone: "error" }).children("paused")
				: Typography(h, { tone: "error" }).children(
						"paused",
						" · last data ",
						RelativeTime(h, { value: sync.lastSyncedAt, ...clock }),
					)
		case "failing":
			return Typography(h, { tone: "error", truncate: true })
				.attr("title", sync.error)
				.children("sync failing: ", sync.error)
	}
}

/** Tooltip trigger ids: one per cell with a tooltip. */
export const triggerIds = (row: RailwayServiceRow) => {
	const key = rowKey(row)
	return { memory: `railway-mem-${key}`, cpu: `railway-cpu-${key}` }
}

export const NOTE = "Summed across replicas."

const Row = <M>(h: Html.H<M>, view: RailwayRowView, inputs: RailwayTableInputs<M>) => {
	const ids = triggerIds(view)
	return h.a
		.key(rowKey(view))
		.attrs({
			class: ROW_LINK_CLASS,
			href: hrefOf(
				AppRoute.InfraRailwayService({
					serviceId: view.serviceId,
					search: { environmentId: view.environmentId },
				}),
			),
		})
		.children(
			h.div.class("w-0 min-w-60 flex-1").children(
				Typography(h, {
					size: "xs",
					tone: "foreground",
					weight: "medium",
					mono: true,
					truncate: true,
					as: "div",
					className: "group-hover:text-primary",
				})
					.attr("title", view.displayName)
					.children(view.displayName),
			),
			h.div
				.class("w-36 text-right")
				.children(
					inputs.tooltip.trigger(
						AvgPeak(
							h,
							{ avg: view.memoryAvg, peak: view.memoryMax, format: formatBytes, note: NOTE },
							{},
						),
						ids.memory,
					),
				),
			h.div
				.class("w-36 text-right")
				.children(
					inputs.tooltip.trigger(
						AvgPeak(
							h,
							{ avg: view.cpuAvg, peak: view.cpuMax, format: formatVcpu, note: NOTE },
							{},
						),
						ids.cpu,
					),
				),
			inputs.showLimits &&
				h.div.class("hidden w-40 lg:block").children(
					MeterRows(h, [
						{ label: "CPU", fraction: view.cpuOfLimit },
						{ label: "MEM", fraction: view.memoryOfLimit },
					]),
				),
			h.div
				.class("w-20 text-right text-xs tabular-nums text-foreground-soft")
				.children(String(view.replicas)),
			h.div.class("w-24 text-right").children(
				RelativeTime(h, {
					value: view.lastSeen,
					...inputs.clock,
					mono: true,
					className: typographyClass({ size: "2xs", tone: "muted", className: "cursor-default" }),
				}),
			),
		)
}

export type RailwayTableInputs<M> = Readonly<{
	services: ReadonlyArray<RailwayServiceRow>
	environments: ReadonlyArray<RailwayEnvironmentStatus>
	authFailed: boolean
	showLimits: boolean
	sort: Sort<SortKey>
	clock: Clock
	tooltip: TooltipParts
	onSort: (key: SortKey) => M
}>

export const RailwayTable = <M>(h: Html.H<M>, inputs: RailwayTableInputs<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Railway services" },
		columns(h, inputs.showLimits, inputs.sort, inputs.onSort),
		Arr.flatMap(
			groupedRows(inputs.services, inputs.environments, inputs.authFailed, inputs.sort),
			(group) => [
				HStack(h, {
					gap: "2.5",
					align: "center",
					className: "border-b border-border-subtle bg-surface-sunken px-4 py-2 font-mono text-2xs",
				})
					.key(`group-${group.key}`)
					.children(
						Typography(h, { tone: "foreground", weight: "medium" }).children(group.projectName),
						Typography(h, { tone: "muted" }).children("/ ", group.environmentName),
						HStack(h, {
							gap: "1.5",
							align: "center",
							shrink: true,
							as: "span",
							className: "ml-auto text-muted-foreground",
						}).children(
							h.span
								.class("shrink-0")
								.children(
									String(group.services.length),
									" ",
									pluralize(group.services.length, "service"),
									" ·",
									" ",
									formatBytes(group.memoryAvg),
									" ·",
								),
							SyncNote(h, group.sync, inputs.clock),
						),
					),
				...Arr.map(group.services, (view) => Row(h, view, inputs)),
			],
		),
	)
