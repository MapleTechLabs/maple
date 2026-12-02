// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The fleet's database table: one row per database, its stats for the window beside it. */
import type { Html } from "@effect/ui/html"
import type { V2PlanetScaleDatabase } from "@maple/domain/http/v2"
import { EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { formatLag, formatStoragePercent } from "@maple/views/charts/planetscale-metric-series"
import { Column, columnClass } from "@maple/views/kit/Column"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { formatWholePercent } from "../../../../page/infra/kit/format"
import type { DatabaseStat } from "../../../../page/infra-integrations/planetscale/data"
import type { SortKey } from "../../../../page/infra-integrations/planetscale/list/model"
import {
	abnormalState,
	lagClass,
	MISSING,
	utilizationClass,
} from "../../../../page/infra-integrations/planetscale/metrics"
import { type Sort, sortRowsByField } from "../../../../page/kit/table-sort"
import { AppRoute, hrefOf } from "../../../../route"
import { ColumnHead, DataTable, DataTableEmpty, ROW_LINK_CLASS, SkeletonRows } from "../../../kit/DataTable"

interface DatabaseRow {
	readonly id: string
	readonly name: string
	readonly kind: string
	readonly region: string | null
	readonly plan: string | null
	readonly state: string | null
	readonly branchCount: number
	readonly hasStats: boolean
	readonly connectionsAvg: number
	readonly cpuMaxPercent: number
	readonly memMaxPercent: number
	readonly storageUsedPercent: number
	readonly replicaLagMaxSeconds: number
}

const META_WIDTH = "w-24"
const META_HIDDEN = "hidden xl:flex"

const COLUMNS: ReadonlyArray<{
	label: string
	/** `null` for a column that does not sort. */
	key: SortKey | null
	width: string
	align?: "right"
	hidden?: string
	metric?: boolean
}> = [
	{ label: "Database", key: "name", width: columnClass({ min: "48" }) },
	{ label: "Region", key: null, width: META_WIDTH, hidden: META_HIDDEN },
	{ label: "Plan", key: null, width: META_WIDTH, hidden: META_HIDDEN },
	{ label: "Branches", key: "branchCount", width: "w-20", align: "right", hidden: "hidden md:flex" },
	{ label: "Connections", key: "connectionsAvg", width: "w-24", align: "right", metric: true },
	{ label: "CPU (max)", key: "cpuMaxPercent", width: "w-24", align: "right", metric: true },
	{
		label: "Memory (max)",
		key: "memMaxPercent",
		width: "w-28",
		align: "right",
		hidden: "hidden md:flex",
		metric: true,
	},
	{ label: "Storage", key: "storageUsedPercent", width: "w-20", align: "right", metric: true },
	{ label: "Replica lag", key: "replicaLagMaxSeconds", width: "w-24", align: "right", metric: true },
]

/** Sortable heads only when `onSort` is given; `metricsPaused` drops the metric columns. */
const HeaderCells = <M>(
	h: Html.H<M>,
	sort: Readonly<{ sort: Sort<SortKey>; onSort: (key: SortKey) => M }> | undefined,
	metricsPaused: boolean,
) =>
	Arr.map(
		Arr.filter(COLUMNS, (column) => !metricsPaused || column.metric !== true),
		(column) =>
			ColumnHead(h, {
				label: column.label,
				width: column.width,
				align: column.align,
				hidden: column.hidden,
				sort:
					sort === undefined || column.key === null
						? undefined
						: {
								onSort: sort.onSort(column.key),
								isActive: sort.sort.key === column.key,
								dir: sort.sort.dir,
							},
			}),
	)

export const DatabaseTableLoading = <M>(h: Html.H<M>) =>
	DataTable(
		h,
		{ ariaLabel: "Databases" },
		HeaderCells(h, undefined, false),
		SkeletonRows(h, 3, () => [
			Column(h, { min: "48" }).children(Skeleton(h, { className: "h-4 w-44" })),
			Skeleton(h, { className: "hidden h-3 w-24 xl:block" }),
			Skeleton(h, { className: "hidden h-3 w-24 xl:block" }),
			Skeleton(h, { className: "hidden h-3 w-20 md:block" }),
			Skeleton(h, { className: "h-3 w-24" }),
			Skeleton(h, { className: "h-3 w-24" }),
			Skeleton(h, { className: "hidden h-3 w-28 md:block" }),
			Skeleton(h, { className: "h-3 w-20" }),
			Skeleton(h, { className: "h-3 w-24" }),
		]),
	)

const toRow = (db: V2PlanetScaleDatabase, statsByName: ReadonlyMap<string, DatabaseStat>): DatabaseRow => {
	const stats = statsByName.get(Str.toLowerCase(db.name))
	return {
		id: db.id,
		name: db.name,
		kind: db.kind,
		region: db.region,
		plan: db.plan,
		state: db.state,
		branchCount: db.branches.length,
		hasStats: stats !== undefined,
		connectionsAvg: stats?.connectionsAvg ?? MISSING,
		cpuMaxPercent: stats?.cpuMaxPercent ?? MISSING,
		memMaxPercent: stats?.memMaxPercent ?? MISSING,
		storageUsedPercent: stats?.storageUsedPercent ?? MISSING,
		replicaLagMaxSeconds: stats?.replicaLagMaxSeconds ?? MISSING,
	}
}

const CELL = "text-right text-xs tabular-nums text-foreground-soft"

const MetaCell = <M>(h: Html.H<M>, text: string | null) =>
	Typography(h, {
		as: "div",
		size: "xs",
		tone: "subtle",
		mono: true,
		truncate: true,
		className: cn("hidden", META_WIDTH, "xl:block"),
	}).children(text ?? EMPTY_VALUE)

/** The database engine's logo, named for screen readers and on hover. */
const EngineIcon = <M>(h: Html.H<M>, kind: string) => {
	const label = kind === "postgresql" ? "Postgres" : "MySQL / Vitess"
	return HStack(h, { as: "span", inline: true, shrink: false })
		.attr("title", label)
		.children(
			Icon(h, kind === "postgresql" ? "PostgresIcon" : "VitessIcon", { size: 14 }).attrs({
				role: "img",
				"aria-label": label,
			}),
		)
}

const MetricCells = <M>(h: Html.H<M>, row: DatabaseRow) => [
	h.div.class(cn("w-24", CELL)).children(row.hasStats ? formatNumber(row.connectionsAvg) : EMPTY_VALUE),
	h.div
		.class(cn("w-24", CELL, row.hasStats && utilizationClass(row.cpuMaxPercent)))
		.children(row.hasStats ? formatWholePercent(row.cpuMaxPercent / 100) : EMPTY_VALUE),
	h.div
		.class(cn("hidden w-28", CELL, "md:block", row.hasStats && utilizationClass(row.memMaxPercent)))
		.children(row.hasStats ? formatWholePercent(row.memMaxPercent / 100) : EMPTY_VALUE),
	h.div
		.class(
			cn("w-20", CELL, row.storageUsedPercent !== MISSING && utilizationClass(row.storageUsedPercent)),
		)
		.children(
			row.storageUsedPercent === MISSING ? EMPTY_VALUE : formatStoragePercent(row.storageUsedPercent),
		),
	h.div
		.class(cn("w-24", CELL, row.hasStats && lagClass(row.replicaLagMaxSeconds)))
		.children(row.hasStats ? formatLag(row.replicaLagMaxSeconds) : EMPTY_VALUE),
]

const DatabaseRowView = <M>(h: Html.H<M>, row: DatabaseRow, metricsPaused: boolean) => {
	const state = abnormalState(row.state)
	return h.a
		.key(row.id)
		.attrs({
			class: ROW_LINK_CLASS,
			href: hrefOf(AppRoute.InfraPlanetscaleDatabase({ dbName: row.name, search: {} })),
		})
		.children(
			HStack(h, {
				gap: "2",
				align: "center",
				grow: true,
				className: "w-0 min-w-48 overflow-hidden",
			}).children(
				EngineIcon(h, row.kind),
				h.span
					.attrs({
						class: "min-w-0 truncate font-mono text-xs font-medium text-foreground group-hover:text-primary",
						title: row.name,
					})
					.children(row.name),
				state !== null && Badge(h, { variant: "warn", className: "shrink-0" }).children(state),
			),
			MetaCell(h, row.region),
			MetaCell(h, row.plan),
			h.div.class(cn("hidden w-20", CELL, "md:block")).children(String(row.branchCount)),
			...(metricsPaused ? [] : MetricCells(h, row)),
		)
}

export type DatabaseTableInputs<M> = Readonly<{
	databases: ReadonlyArray<V2PlanetScaleDatabase>
	stats: ReadonlyArray<DatabaseStat>
	sort: Sort<SortKey>
	onSort: (key: SortKey) => M
	isWaiting: boolean
	metricsPaused: boolean
	emptyMessage: string
}>

export const DatabaseTable = <M>(h: Html.H<M>, inputs: DatabaseTableInputs<M>) => {
	const statsByName = new Map(Arr.map(inputs.stats, (row) => [Str.toLowerCase(row.database), row]))
	const unsorted = Arr.map(inputs.databases, (db) => toRow(db, statsByName))
	const rows = sortRowsByField(unsorted, inputs.sort)
	return DataTable(
		h,
		{ ariaLabel: "PlanetScale databases", isWaiting: inputs.isWaiting },
		HeaderCells(h, { sort: inputs.sort, onSort: inputs.onSort }, inputs.metricsPaused),
		rows.length === 0
			? [DataTableEmpty(h, [inputs.emptyMessage])]
			: Arr.map(rows, (row) => DatabaseRowView(h, row, inputs.metricsPaused)),
	)
}
