/** The CI tab's loading states (Effect UI): the whole tab, and the runs table alone. */
import { cn } from "@maple/ui/lib/utils"
import type { Html } from "effect/ui/html"
import { Grid } from "@maple/views/kit/Grid"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SectionHeading } from "../../../kit/SectionHeading"
import { JOB_LANE, RUN_LANE, WORKFLOW_LANE } from "./ci-lanes"
import { Busy, type SkeletonColumn, TableSkeleton } from "./ListSkeletons"
import { Bar, BusyPage, CHIP_BAR, ChartCardSkeleton, HeadlineSkeleton } from "./Skeletons"

const RUN_COLUMNS: ReadonlyArray<SkeletonColumn> = [
	{
		label: "Result",
		head: cn("px-3 sm:px-4", RUN_LANE.result),
		cell: "px-3 py-2.5 align-top sm:px-4",
		bar: CHIP_BAR,
	},
	{ label: "Run", head: "px-3", cell: "px-3 py-2.5", lead: true },
	{
		label: "Duration",
		head: cn("w-24 px-3", RUN_LANE.duration),
		cell: cn("px-3 py-2.5 align-top", RUN_LANE.duration),
		bar: "h-3 w-12",
		align: "right",
	},
	{
		label: "Started",
		head: cn("w-24 px-3", RUN_LANE.started),
		cell: cn("px-3 py-2.5 align-top", RUN_LANE.started),
		bar: "h-3 w-10",
		align: "right",
	},
	{
		label: "Links",
		isLabelHidden: true,
		head: cn("w-48 px-4", RUN_LANE.links),
		cell: cn("px-4 py-2.5 align-top", RUN_LANE.links),
		bar: "h-4 w-20 rounded-md",
		align: "right",
	},
]

const figure = (label: string, lane: string, edge: "px-3" | "px-4" = "px-3"): SkeletonColumn => ({
	label,
	head: cn("w-24", edge, lane),
	cell: cn(edge, lane),
	align: "right",
})

const WORKFLOW_COLUMNS: ReadonlyArray<SkeletonColumn> = [
	{ label: "Workflow", head: "px-4", cell: "px-4 py-2.5", lead: true },
	{ label: "Runs", head: "w-20 px-3", cell: "px-3", bar: "h-3 w-8", align: "right" },
	{ label: "Fail rate", head: "w-24 px-3", cell: "px-3", align: "right" },
	figure("p50", WORKFLOW_LANE.percentile),
	figure("p95", WORKFLOW_LANE.percentile),
	figure("CI time", WORKFLOW_LANE.ciTime),
	{
		label: "Last run",
		head: cn("w-44 px-4", WORKFLOW_LANE.lastRun),
		cell: cn("px-4", WORKFLOW_LANE.lastRun),
		bar: "h-3 w-24",
	},
]

const JOB_COLUMNS: ReadonlyArray<SkeletonColumn> = [
	{ label: "Job", head: "px-4", cell: "px-4 py-2.5", lead: true },
	{ label: "Runs", head: "w-20 px-3", cell: "px-3", bar: "h-3 w-8", align: "right" },
	{ label: "Fail rate", head: "w-24 px-3", cell: "px-3", align: "right" },
	{
		label: "Retried",
		head: cn("w-20 px-3", JOB_LANE.retried),
		cell: cn("px-3", JOB_LANE.retried),
		bar: "h-3 w-6",
		align: "right",
	},
	figure("p50", JOB_LANE.percentile),
	figure("p95", JOB_LANE.percentile),
	figure("Wait p50", JOB_LANE.wait),
	figure("Wait p95", JOB_LANE.wait, "px-4"),
]

/** The runs list while its first page loads. */
export const RunsTableSkeleton = <M>(h: Html.H<M>) =>
	Busy(h, "Loading CI runs", Panel(h).children(TableSkeleton(h, RUN_COLUMNS)))

const TablePanel = <M>(h: Html.H<M>, title: string, columns: ReadonlyArray<SkeletonColumn>) =>
	Panel(h).children(PanelHeader(h, { title }), TableSkeleton(h, columns, { count: 4 }))

/** The CI tab before its first answer and while the charts load, under the tab's own stat labels. */
export const CiSkeleton = <M>(h: Html.H<M>, headline: ReadonlyArray<string>) =>
	BusyPage(h, "Loading CI analytics", [
		HeadlineSkeleton(h, headline, { columns: 3, className: "@4xl/rail:grid-cols-6" }),
		Grid(h, { lg: 2, gap: "6" }).children(
			ChartCardSkeleton(h, "Runs by result", "bar"),
			ChartCardSkeleton(h, "Run time", "line"),
		),
		TablePanel(h, "Workflows", WORKFLOW_COLUMNS),
		TablePanel(h, "Jobs by CI time", JOB_COLUMNS),
		VStack(h, { gap: "3", as: "section" }).children(
			HStack(h, { justify: "between", wrap: true, className: "gap-x-3 gap-y-2" }).children(
				SectionHeading(h, { title: "Runs" }),
				Bar(h, "h-8 w-36 rounded-lg sm:h-7"),
			),
			Panel(h).children(TableSkeleton(h, RUN_COLUMNS, { count: 4 })),
		),
	])
