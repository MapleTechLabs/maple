/** The Supabase projects table (Effect UI), as `supabase/list/view-table`. */
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatPercent, formatRate } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Meter } from "@maple/views/kit/Meter"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { TimeSearch } from "../../../kit/time-controls"
import { collectingLabel, SATURATION } from "../model/supabase/health"
import { formatBytesOfAllocatable } from "../../infra/kit/format"
import type { ProjectView } from "./derive"
import { AppRoute, hrefOf } from "../../../route"
import { ColumnHead, DataTable, NUMERIC_CELL, DataTableRowLink, SkeletonRows } from "../../../kit/DataTable"
import { HealthPill } from "../supabase-kit/parts"

// Each lane shows from the page width where the row still fits, last in first out: 536px of row with
// the narrowest name, 648 with CPU, 832 with memory, 1016 with disk, 1128 with collecting, plus the
// page's 56px of gutter and scrollbar.
const LANE = {
	traffic: "hidden @min-[592px]/page:flex",
	cpu: "hidden @min-[704px]/page:flex",
	memory: "hidden @min-[888px]/page:flex",
	disk: "hidden @min-[1072px]/page:flex",
	collecting: "hidden @min-[1184px]/page:flex",
}

const COLUMNS: ReadonlyArray<{ label: string; width: string; align?: "right"; hidden?: string }> = [
	{ label: "Project", width: "w-0 flex-1 min-w-40" },
	{ label: "Status", width: "w-20" },
	{ label: "CPU", width: "w-24", hidden: LANE.cpu },
	{ label: "Memory", width: "w-42", hidden: LANE.memory },
	{ label: "Disk", width: "w-42", hidden: LANE.disk },
	{ label: "Connections", width: "w-20", align: "right" },
	{ label: "Req / min", width: "w-16", align: "right", hidden: LANE.traffic },
	{ label: "Issues", width: "w-14", align: "right", hidden: LANE.traffic },
	{ label: "Collecting", width: "w-24", align: "right", hidden: LANE.collecting },
]

const columns = <M>(h: Html.H<M>) =>
	Arr.map(COLUMNS, (column) =>
		ColumnHead(h, {
			label: column.label,
			width: column.width,
			align: column.align,
			hidden: column.hidden,
		}),
	)

export const SupabaseTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Supabase projects" },
		columns(h),
		SkeletonRows(h, 4, () => [
			h.div
				.class("w-0 min-w-40 flex-1 space-y-1.5")
				.children(Skeleton(h, { className: "h-3.5 w-36" }), Skeleton(h, { className: "h-2.5 w-48" })),
			Skeleton(h, { className: "h-4 w-20" }),
			Skeleton(h, { className: cn("h-1.5 w-24", LANE.cpu) }),
			Skeleton(h, { className: cn("h-1.5 w-42", LANE.memory) }),
			Skeleton(h, { className: cn("h-1.5 w-42", LANE.disk) }),
			Skeleton(h, { className: "h-3 w-20" }),
			Skeleton(h, { className: cn("h-3 w-16", LANE.traffic) }),
			Skeleton(h, { className: cn("h-3 w-14", LANE.traffic) }),
			Skeleton(h, { className: cn("h-3 w-24", LANE.collecting) }),
		]),
	)

const MUTED = typographyClass({ size: "2xs", tone: "muted", mono: true })
const NUMBER = cn(NUMERIC_CELL, typographyClass({ tone: "soft" }))

/** A utilisation bar, its percent and, given a size, the bytes; a project without metrics shows an empty track. */
const UsageCell = <M>(h: Html.H<M>, label: string, lane: string, fraction: number | null, total = 0) =>
	h.div.class(cn("items-center gap-2", lane)).children(
		Meter(h, {
			value: fraction ?? 0,
			tone: fraction !== null && fraction >= SATURATION ? "warn" : "ok",
			className: "h-1 w-10 shrink-0",
			label: fraction === null ? undefined : `${label} ${formatPercent(fraction)}`,
		}),
		Typography(h, { size: "2xs", numeric: true, tone: fraction === null ? "muted" : "soft" }).children(
			fraction === null ? EMPTY_VALUE : formatPercent(fraction),
		),
		fraction !== null &&
			total > 0 &&
			Typography(h, { size: "2xs", tone: "muted", numeric: true, truncate: true }).children(
				formatBytesOfAllocatable(Num.multiply(fraction, total), total),
			),
	)

const ConnectionsCell = <M>(h: Html.H<M>, view: ProjectView) => {
	const metrics = view.metrics
	if (metrics === null) return h.span.class(MUTED).children(EMPTY_VALUE)
	const peak = Num.round(metrics.connectionsMax, 0)
	const limit = metrics.maxConnections
	const isNear = limit !== null && peak >= Num.multiply(limit, SATURATION)
	return h.span
		.attrs({
			class: cn(NUMBER, isNear && "text-severity-warn"),
			title:
				limit === null ? "Peak Postgres connections" : "Peak Postgres connections of max_connections",
		})
		.children(limit === null ? String(peak) : `${peak} / ${limit}`)
}

const NumberCell = <M>(h: Html.H<M>, value: number | null, className: string) =>
	h.div
		.class(cn("justify-end", className))
		.children(
			h.span
				.class(value === null ? MUTED : NUMBER)
				.children(value === null ? EMPTY_VALUE : formatRate(value)),
		)

const CollectingCell = <M>(h: Html.H<M>, view: ProjectView) => {
	const isWaiting = view.collection === "waiting" && !view.logsEnabled
	return h.span
		.attrs({
			class: cn(MUTED, "truncate"),
			title: isWaiting ? "Waiting for the first scrape" : collectingLabel(view),
		})
		.children(isWaiting ? "Waiting" : collectingLabel(view))
}

const Row = <M>(h: Html.H<M>, view: ProjectView, time: TimeSearch) => {
	const metrics = view.metrics
	const logs = (value: number) => (metrics === null || !view.logsEnabled ? null : value)
	return DataTableRowLink(
		h,
		hrefOf(AppRoute.InfraSupabaseProject({ projectRef: view.ref, search: time })),
		view.health._tag === "Paused" ? "opacity-60" : undefined,
	)
		.key(view.ref)
		.children(
			VStack(h, { gap: "0.5", grow: true, className: "w-0 min-w-40" }).children(
				Typography(h, {
					size: "xs",
					tone: "foreground",
					weight: "medium",
					mono: true,
					truncate: true,
					className: "group-hover:text-primary",
				})
					.attr("title", view.displayName)
					.children(view.displayName),
				Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true }).children(
					view.region === "" ? view.ref : `${view.ref} · ${view.region}`,
				),
			),
			h.div.class("w-20").children(HealthPill(h, view.health)),
			UsageCell(h, "CPU", cn("w-24", LANE.cpu), metrics?.cpuAvg ?? null),
			UsageCell(h, "Memory", cn("w-42", LANE.memory), metrics?.memoryAvg ?? null, metrics?.memoryTotal),
			UsageCell(h, "Disk", cn("w-42", LANE.disk), metrics?.diskUsedMax ?? null, metrics?.diskSize),
			HStack(h, { align: "stretch", justify: "end", className: "w-20" }).children(
				ConnectionsCell(h, view),
			),
			NumberCell(h, logs(metrics?.requestsPerMinute ?? 0), cn("w-16", LANE.traffic)),
			NumberCell(h, logs(metrics?.issueCount ?? 0), cn("w-14", LANE.traffic)),
			h.div.class(cn("w-24 justify-end", LANE.collecting)).children(CollectingCell(h, view)),
		)
}

export const SupabaseTable = <M>(
	h: Html.H<M>,
	projects: ReadonlyArray<ProjectView>,
	isWaiting: boolean,
	time: TimeSearch,
) =>
	DataTable(
		h,
		{ ariaLabel: "Supabase projects", isWaiting },
		columns(h),
		Arr.map(projects, (view) => Row(h, view, time)),
	)
