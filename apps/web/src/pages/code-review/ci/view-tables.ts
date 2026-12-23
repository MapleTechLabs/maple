/** The CI tab's workflows and jobs tables (Effect UI). */
import { CI_JOBS_LISTED } from "@maple/domain/http"
import { TextLink } from "@maple/views/kit/TextLink"
import type {
	CodeReviewCiJob,
	CodeReviewCiPipeline,
	CodeReviewCiRedStreak,
	GithubRepoSummary,
	VcsRepositoryId,
} from "@maple/domain/http"
import { EMPTY_VALUE, formatDuration, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import {
	clickableRowClass,
	LaneTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, DateTime, Array as Arr, Option } from "effect"
import { failRate } from "../model/kit/ci-format"
import { formatSpan } from "../model/kit/code-review-format"
import { AppRoute, hrefOf } from "../../../route"
import { ListRelativeTime, RelativeTime } from "../../../kit/RelativeTime"
import { JOB_LANE, WORKFLOW_LANE } from "../kit/ci-lanes"
import { CiResultBadge, traceKept } from "../kit/Parts"
import { CiMessage as Msg, type H } from "./def"

export type TimeContext = Readonly<{ nowMs: number; timeZone: string }>

const rateOf = (rate: number | null) => (rate === null ? EMPTY_VALUE : formatPercent(rate))
const ciTimeOf = (ms: number) => formatSpan(Num.divideUnsafe(ms, 1000))

/** `owner/name`, as GitHub writes it; a repository without an owner is just its name. */
const repositoryLabel = (row: { readonly owner: string; readonly repository: string }) =>
	row.owner === "" ? row.repository : `${row.owner}/${row.repository}`

const FIGURE = "px-3 text-right tabular-nums"
const FIGURE_HEAD = "w-24 px-3 text-right font-normal"

const NUMERIC = typographyClass({ numeric: true, className: "px-3 text-right" })

const rateClass = (rate: number | null) =>
	cn(NUMERIC, rate !== null && rate > 0 ? TONE_TEXT.crit : "text-muted-foreground")

const Head = (h: H, cells: ReadonlyArray<readonly [string, string, string?]>) =>
	TableHeader(h, { className: "bg-surface-sunken" }).children(
		TableRow(h).children(
			Arr.map(cells, ([label, className, title]) =>
				title === undefined
					? TableHead(h, [label], className)
					: TableHead(h, [label], className).attr("title", title),
			),
		),
	)

const Meta = (h: H, title: string, children: ReadonlyArray<string>) =>
	h.div
		.class("mt-0.5 truncate text-xs text-muted-foreground")
		.attr("title", title)
		.children(...children)

/** Where the streak began and the commit that last passed. */
const RedStreakLine = (h: H, red: CodeReviewCiRedStreak, time: TimeContext) => {
	const traceHref = hrefOf(
		AppRoute.Trace({
			traceId: red.firstFailedTraceId,
			search: { t: DateTime.formatIso(DateTime.makeUnsafe(red.since)) },
		}),
	)
	const revision = TruncatedId(h, { value: red.firstFailedRevision, kind: "sha" })
	return HStack(h, {
		align: "center",
		wrap: true,
		className: "mt-1 gap-x-1.5 text-xs text-muted-foreground",
	}).children(
		h.span.children("First failed at"),
		// The commit alone once the run's trace has expired.
		traceKept(red.since, time.nowMs)
			? TextLink(h, { href: traceHref, tone: "foreground" })
					.attrs({ title: "Open the first failed run's trace" })
					// The innermost handler wins, so the row's click stays off; the page follows the link.
					.on("click", Msg.ClickedTraceLink({ url: traceHref }), { preventDefault: true })
					.children(revision)
			: Typography(h, { tone: "foreground" }).children(revision),
		RelativeTime(h, { value: red.since, variant: "short", ...time }),
		h.span.attr("aria-hidden", "true").children("·"),
		red.lastGreenRevision === null
			? h.span.children("no green run in this window")
			: h.span.children(
					"last green",
					" ",
					TruncatedId(h, {
						value: red.lastGreenRevision,
						kind: "sha",
						className: "text-foreground",
					}),
				),
	)
}

const WorkflowRow = (
	h: H,
	row: CodeReviewCiPipeline,
	selected: string | undefined,
	repo: VcsRepositoryId | undefined,
	time: TimeContext,
) => {
	const isActive = selected === row.pipeline
	const rate = failRate(row)
	const select = Msg.ClickedWorkflow({ pipeline: row.pipeline, repo })
	return TableRow(h, clickableRowClass(isActive))
		.key(`${row.owner}/${row.repository}/${row.pipeline}`)
		.on("click", select)
		.children(
			LaneTableCell(h, isActive, "px-4 py-2.5 leading-normal").children(
				Pressable(h, {
					isSelected: isActive,
					className:
						"flex w-full min-w-0 items-center gap-2 text-left focus-visible:underline focus-visible:ring-0",
				})
					.on("click", select)
					.children(
						Typography(h, { weight: "medium", truncate: true })
							.attr("title", row.pipeline)
							.children(row.pipeline),
						row.red === null
							? null
							: Badge(h, { size: "sm", variant: "crit", className: "shrink-0" }).children(
									"Failing · ",
									formatNumber(row.red.failedRuns),
									" ",
									row.red.failedRuns === 1 ? "run" : "runs",
								),
					),
				Meta(h, repositoryLabel(row), [repositoryLabel(row)]),
				row.red === null ? null : RedStreakLine(h, row.red, time),
			),
			TableCell(h, NUMERIC).children(formatNumber(row.runs)),
			TableCell(h, rateClass(rate)).children(rateOf(rate)),
			TableCell(h, cn(FIGURE, WORKFLOW_LANE.percentile)).children(formatDuration(row.p50DurationMs)),
			TableCell(h, cn(FIGURE, WORKFLOW_LANE.percentile)).children(formatDuration(row.p95DurationMs)),
			TableCell(h, cn(FIGURE, WORKFLOW_LANE.ciTime)).children(ciTimeOf(row.totalDurationMs)),
			TableCell(h, cn("px-4", WORKFLOW_LANE.lastRun)).children(
				HStack(h, { gap: "2", as: "span" }).children(
					CiResultBadge(h, row.lastResult),
					ListRelativeTime(h, {
						value: row.lastStartedAt,
						variant: "short",
						className: typographyClass({ size: "xs", tone: "muted" }),
						...time,
					}),
				),
			),
		)
}

/** The row's repository when a second one has a workflow of that name, so a click picks this one. */
export const repoToPick = (
	row: CodeReviewCiPipeline,
	pipelines: ReadonlyArray<CodeReviewCiPipeline>,
	repositories: ReadonlyArray<GithubRepoSummary>,
): VcsRepositoryId | undefined =>
	Arr.filter(pipelines, (other) => other.pipeline === row.pipeline).length > 1
		? Option.getOrUndefined(Arr.findFirst(repositories, (repo) => repo.fullName === repositoryLabel(row)))
				?.id
		: undefined

export const WorkflowsTable = (
	h: H,
	pipelines: ReadonlyArray<CodeReviewCiPipeline>,
	selected: string | undefined,
	repositories: ReadonlyArray<GithubRepoSummary>,
	time: TimeContext,
) =>
	Panel(h).children(
		PanelHeader(h, { title: "Workflows" }),
		pipelines.length === 0
			? EmptyMessage(h, { className: "px-4 py-6" }).children("No workflows ran in this window")
			: Table(h, { size: "sm", className: "table-fixed" }).children(
					Head(h, [
						["Workflow", "px-4 font-normal"],
						["Runs", "w-20 px-3 text-right font-normal"],
						["Fail rate", "w-24 px-3 text-right font-normal"],
						["p50", cn(FIGURE_HEAD, WORKFLOW_LANE.percentile)],
						["p95", cn(FIGURE_HEAD, WORKFLOW_LANE.percentile)],
						["CI time", cn(FIGURE_HEAD, WORKFLOW_LANE.ciTime)],
						["Last run", cn("w-44 px-4 font-normal", WORKFLOW_LANE.lastRun)],
					]),
					TableBody(h).children(
						Arr.map(pipelines, (row) =>
							WorkflowRow(h, row, selected, repoToPick(row, pipelines, repositories), time),
						),
					),
				),
	)

const WAIT_TITLE = "How long the job waited for a runner"

const JobRow = (h: H, row: CodeReviewCiJob) => {
	const rate = failRate(row)
	return TableRow(h)
		.key(`${row.owner}/${row.repository}/${row.pipeline}/${row.job}`)
		.children(
			TableCell(h, "px-4 py-2.5 leading-normal").children(
				Typography(h, { weight: "medium", truncate: true, as: "div" })
					.attr("title", row.job)
					.children(row.job),
				Meta(h, `${repositoryLabel(row)} · ${row.pipeline}`, [
					row.pipeline,
					" · ",
					repositoryLabel(row),
				]),
			),
			TableCell(h, NUMERIC).children(formatNumber(row.runs)),
			TableCell(h, rateClass(rate)).children(rateOf(rate)),
			TableCell(h, cn(FIGURE, "text-muted-foreground", JOB_LANE.retried)).children(
				formatNumber(row.retried),
			),
			TableCell(h, cn(FIGURE, JOB_LANE.percentile)).children(formatDuration(row.p50DurationMs)),
			TableCell(h, cn(FIGURE, JOB_LANE.percentile)).children(formatDuration(row.p95DurationMs)),
			TableCell(h, cn(FIGURE, "text-muted-foreground", JOB_LANE.wait)).children(
				formatDuration(row.p50QueueMs),
			),
			TableCell(h, cn(FIGURE, "px-4 text-muted-foreground", JOB_LANE.wait)).children(
				formatDuration(row.p95QueueMs),
			),
		)
}

export const JobsTable = (h: H, jobs: ReadonlyArray<CodeReviewCiJob>) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Jobs by CI time",
			description:
				jobs.length < CI_JOBS_LISTED
					? undefined
					: `Only the top ${CI_JOBS_LISTED} are listed. Pick a workflow to list its own jobs.`,
		}),
		jobs.length === 0
			? EmptyMessage(h, { className: "px-4 py-6" }).children("No jobs ran in this window")
			: Table(h, { size: "sm", className: "table-fixed" }).children(
					Head(h, [
						["Job", "px-4 font-normal"],
						["Runs", "w-20 px-3 text-right font-normal"],
						["Fail rate", "w-24 px-3 text-right font-normal"],
						["Retried", cn("w-20 px-3 text-right font-normal", JOB_LANE.retried)],
						["p50", cn(FIGURE_HEAD, JOB_LANE.percentile)],
						["p95", cn(FIGURE_HEAD, JOB_LANE.percentile)],
						["Wait p50", cn(FIGURE_HEAD, JOB_LANE.wait), WAIT_TITLE],
						["Wait p95", cn(FIGURE_HEAD, "px-4", JOB_LANE.wait), WAIT_TITLE],
					]),
					TableBody(h).children(Arr.map(jobs, (row) => JobRow(h, row))),
				),
	)
