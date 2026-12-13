// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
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
import { collectingLabel, SATURATION } from "../model/supabase/health"
import { formatBytesOfAllocatable } from "../../infra/kit/format"
import type { ProjectView } from "./derive"
import { AppRoute, hrefOf } from "../../../route"
import { ColumnHead, DataTable, NUMERIC_CELL, ROW_LINK_CLASS, SkeletonRows } from "../../../kit/DataTable"
import { HealthPill } from "../supabase-kit/parts"

const COLUMNS: ReadonlyArray<{ label: string; width: string; align?: "right"; hidden?: string }> = [
	{ label: "Project", width: "w-0 flex-1 min-w-40" },
	{ label: "Status", width: "w-20" },
	{ label: "CPU", width: "w-24", hidden: "hidden lg:flex" },
	{ label: "Memory", width: "w-44", hidden: "hidden lg:flex" },
	{ label: "Disk", width: "w-44", hidden: "hidden lg:flex" },
	{ label: "Connections", width: "w-20", align: "right" },
	{ label: "Req / min", width: "w-16", align: "right", hidden: "hidden md:flex" },
	{ label: "Issues", width: "w-14", align: "right", hidden: "hidden md:flex" },
	{ label: "Collecting", width: "w-28", align: "right" },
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
			Skeleton(h, { className: "h-4 w-16" }),
			Skeleton(h, { className: "hidden h-1.5 w-24 lg:block" }),
			Skeleton(h, { className: "hidden h-1.5 w-24 lg:block" }),
			Skeleton(h, { className: "hidden h-1.5 w-24 lg:block" }),
			Skeleton(h, { className: "ml-auto h-3 w-16" }),
			Skeleton(h, { className: "ml-auto hidden h-3 w-12 md:block" }),
			Skeleton(h, { className: "ml-auto hidden h-3 w-10 md:block" }),
			Skeleton(h, { className: "ml-auto h-3 w-24" }),
		]),
	)

const MUTED = typographyClass({ size: "2xs", tone: "muted", mono: true })
const NUMBER = cn(NUMERIC_CELL, typographyClass({ tone: "soft" }))

/** A utilisation bar, its percent and, given a size, the bytes; a project without metrics shows an empty track. */
const UsageCell = <M>(h: Html.H<M>, label: string, fraction: number | null, total = 0) =>
	h.div.class(cn("hidden items-center gap-2 lg:flex", label === "CPU" ? "w-24" : "w-44")).children(
		Meter(h, {
			value: fraction ?? 0,
			tone: fraction !== null && fraction >= SATURATION ? "warn" : "ok",
			className: "h-1 w-12 shrink-0",
			label: fraction === null ? undefined : `${label} ${formatPercent(fraction)}`,
		}),
		h.span
			.class(
				cn(
					"text-2xs tabular-nums",
					fraction === null ? "text-muted-foreground" : "text-foreground-soft",
				),
			)
			.children(fraction === null ? EMPTY_VALUE : formatPercent(fraction)),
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

const Row = <M>(h: Html.H<M>, view: ProjectView) => {
	const metrics = view.metrics
	const logs = (value: number) => (metrics === null || !view.logsEnabled ? null : value)
	return h.a
		.key(view.ref)
		.attrs({
			class: cn(ROW_LINK_CLASS, view.health._tag === "Paused" && "opacity-60"),
			href: hrefOf(AppRoute.InfraSupabaseProject({ projectRef: view.ref, search: {} })),
		})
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
			UsageCell(h, "CPU", metrics?.cpuAvg ?? null),
			UsageCell(h, "Memory", metrics?.memoryAvg ?? null, metrics?.memoryTotal),
			UsageCell(h, "Disk", metrics?.diskUsedMax ?? null, metrics?.diskSize),
			HStack(h, { align: "stretch", justify: "end", className: "w-20" }).children(
				ConnectionsCell(h, view),
			),
			NumberCell(h, logs(metrics?.requestsPerMinute ?? 0), "hidden w-16 md:flex"),
			NumberCell(h, logs(metrics?.issueCount ?? 0), "hidden w-14 md:flex"),
			HStack(h, { align: "stretch", justify: "end", className: "w-28" }).children(
				CollectingCell(h, view),
			),
		)
}

export const SupabaseTable = <M>(h: Html.H<M>, projects: ReadonlyArray<ProjectView>, isWaiting: boolean) =>
	DataTable(
		h,
		{ ariaLabel: "Supabase projects", isWaiting },
		columns(h),
		Arr.map(projects, (view) => Row(h, view)),
	)
