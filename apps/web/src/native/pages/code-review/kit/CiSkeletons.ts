// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The CI tab's loading states (Effect UI): the whole tab, and the runs table alone. */
import type { Html } from "@effect/ui/html"
import { Grid } from "@maple/views/kit/Grid"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SectionHeading } from "../../../kit/SectionHeading"
import { Busy, shownFrom, type SkeletonColumn, TableSkeleton } from "./ListSkeletons"
import { Bar, BusyPage, CHIP_BAR, ChartCardSkeleton, HeadlineSkeleton } from "./Skeletons"

const RUN_COLUMNS: ReadonlyArray<SkeletonColumn> = [
	{
		label: "Result",
		head: "w-24 px-3 sm:w-36 sm:px-4",
		cell: "px-3 py-2.5 align-top sm:px-4",
		bar: CHIP_BAR,
	},
	{ label: "Run", head: "px-3", cell: "px-3 py-2.5", lead: true },
	{
		label: "Duration",
		head: "hidden px-3 sm:table-cell sm:w-24",
		cell: "hidden px-3 py-2.5 align-top sm:table-cell",
		bar: "h-3 w-12",
		align: "right",
	},
	{
		label: "Started",
		head: "hidden px-3 md:table-cell md:w-24",
		cell: "hidden px-3 py-2.5 align-top md:table-cell",
		bar: "h-3 w-10",
		align: "right",
	},
	{
		label: "Links",
		isLabelHidden: true,
		head: "hidden px-4 sm:table-cell sm:w-48",
		cell: "hidden px-4 py-2.5 align-top sm:table-cell",
		bar: "h-4 w-20 rounded-md",
		align: "right",
	},
]

const figure = (
	breakpoint: "lg" | "md" | "xl",
	label: string,
	edge: "px-3" | "px-4" = "px-3",
): SkeletonColumn => ({
	label,
	head: `hidden ${edge} ${breakpoint}:table-cell ${breakpoint}:w-24`,
	cell: shownFrom(breakpoint, edge),
	align: "right",
})

const WORKFLOW_COLUMNS: ReadonlyArray<SkeletonColumn> = [
	{ label: "Workflow", head: "px-4", cell: "px-4 py-2.5", lead: true },
	{ label: "Runs", head: "w-20 px-3", cell: "px-3", bar: "h-3 w-8", align: "right" },
	{ label: "Fail rate", head: "w-24 px-3", cell: "px-3", align: "right" },
	figure("lg", "p50"),
	figure("lg", "p95"),
	figure("md", "CI time"),
	{
		label: "Last run",
		head: "hidden px-4 sm:table-cell sm:w-44",
		cell: shownFrom("sm", "px-4"),
		bar: "h-3 w-24",
	},
]

const JOB_COLUMNS: ReadonlyArray<SkeletonColumn> = [
	{ label: "Job", head: "px-4", cell: "px-4 py-2.5", lead: true },
	{ label: "Runs", head: "w-20 px-3", cell: "px-3", bar: "h-3 w-8", align: "right" },
	{ label: "Fail rate", head: "w-24 px-3", cell: "px-3", align: "right" },
	{
		label: "Retried",
		head: "hidden px-3 md:table-cell md:w-20",
		cell: shownFrom("md"),
		bar: "h-3 w-6",
		align: "right",
	},
	figure("lg", "p50"),
	figure("lg", "p95"),
	figure("xl", "Wait p50"),
	figure("xl", "Wait p95", "px-4"),
]

/** The runs list while its first page loads. */
export const RunsTableSkeleton = <M>(h: Html.H<M>) =>
	Busy(h, "Loading CI runs", Panel(h).children(TableSkeleton(h, RUN_COLUMNS)))

const TablePanel = <M>(h: Html.H<M>, title: string, columns: ReadonlyArray<SkeletonColumn>) =>
	Panel(h).children(PanelHeader(h, { title }), TableSkeleton(h, columns, { count: 4 }))

/** The CI tab before its first answer and while the charts load, under the tab's own stat labels. */
export const CiSkeleton = <M>(h: Html.H<M>, headline: ReadonlyArray<string>) =>
	BusyPage(h, "Loading CI analytics", [
		HeadlineSkeleton(h, headline, { columns: 3, className: "xl:grid-cols-6" }),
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
