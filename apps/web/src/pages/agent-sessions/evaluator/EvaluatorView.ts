/** One evaluator's body: its figures, verdict trend, where it runs and its latest scores. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { AiEvaluationBreakdownRow, AiEvaluationScore, AiEvaluatorSummary } from "@maple/domain/http"
import { formatNumber } from "@maple/ui/lib/format"
import { columnClass } from "@maple/views/kit/column.helpers"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { HStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Order } from "effect"
import {
	Th,
	ToolTable,
	ToolTableBody,
	ToolTableFooter,
	ToolTableHead,
	ToolTableRow,
} from "../../../kit/ToolTable"
import type { EvaluatorDetail } from "../../../queries/agent-evals"
import { meanScoreLabel, NO_VALUE, passRateLabel, passRateOf, passRateTone } from "../evals-data"
import { ScoreCells } from "./ScoreCells"

const NARROW = "hidden @min-[720px]/panel:flex"

/** A titled block of the page, with its count. */
export const Section = <M>(
	h: Html.H<M>,
	label: string,
	count: number | undefined,
	children: ReadonlyArray<View.Content<M>>,
) =>
	h.section
		.attrs({ "aria-label": label, class: "@container/panel min-w-0 px-(--page-gutter) pt-5" })
		.children(
			HStack(h, { gap: "2.5", align: "baseline", className: "pb-3" }).children(
				Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children(label),
				count !== undefined &&
					Typography(h, { size: "2xs", tone: "subtle", numeric: true }).children(
						formatNumber(count),
					),
			),
			children,
		)

export const SummaryRow = <M>(h: Html.H<M>, summary: AiEvaluatorSummary) =>
	HStack(h, { gap: "8", wrap: true, className: "px-(--page-gutter) pt-5" }).children(
		StatFigure(h, { label: "Scores", value: formatNumber(summary.scoreCount) }),
		StatFigure(h, { label: "Pass rate", value: passRateLabel(summary) }),
		StatFigure(h, { label: "Mean score", value: meanScoreLabel(summary) }),
		StatFigure(h, { label: "Eval errors", value: formatNumber(summary.errorCount) }),
		StatFigure(h, { label: "Traces", value: formatNumber(summary.traceCount) }),
	)

/** True when the series carries verdicts to draw: a purely numeric evaluator has no pass rate. */
export const hasPassRateTrend = (detail: EvaluatorDetail): boolean =>
	detail.series.length > 1 && Arr.some(detail.series, (bucket) => passRateOf(bucket) !== undefined)

/** Each bucket's pass rate as a bar on a 0-100% scale, oldest first; a bucket where nothing passed
 *  (or with no verdicts) keeps a baseline, so an all-failing stretch still shows. */
export const PassRateBars = <M>(h: Html.H<M>, detail: EvaluatorDetail) =>
	Section(h, "Pass rate over time", undefined, [
		MiniBars(h, {
			values: Arr.map(
				Arr.sort(
					detail.series,
					Order.mapInput(Order.String, (bucket: (typeof detail.series)[number]) => bucket.bucket),
				),
				(bucket) => passRateOf(bucket) ?? 0,
			),
			max: 1,
			floor: 4,
			label: "Pass rate per bucket",
			className: "h-16 w-full text-primary",
		}),
	])

const BreakdownCells = <M>(h: Html.H<M>, row: AiEvaluationBreakdownRow) => [
	Typography(h, {
		size: "xs",
		mono: true,
		tone: "foreground",
		truncate: true,
		className: "min-w-0 flex-1",
	}).children(row.serviceName === "" ? NO_VALUE : row.serviceName),
	Typography(h, {
		size: "xs",
		mono: true,
		tone: "muted",
		truncate: true,
		className: "hidden w-32 shrink-0 @min-[720px]/panel:block",
	}).children(row.deploymentEnv === "" ? NO_VALUE : row.deploymentEnv),
	Typography(h, {
		size: "xs",
		numeric: true,
		align: "right",
		tone: "foreground",
		className: "w-20 shrink-0",
	}).children(formatNumber(row.scoreCount)),
	Typography(h, {
		size: "xs",
		numeric: true,
		align: "right",
		tone: passRateTone(row),
		className: "w-20 shrink-0",
	}).children(passRateLabel(row)),
	Typography(h, {
		size: "xs",
		numeric: true,
		align: "right",
		tone: "muted",
		className: "hidden w-24 shrink-0 @min-[720px]/panel:block",
	}).children(meanScoreLabel(row)),
]

export const BreakdownTable = <M>(h: Html.H<M>, rows: ReadonlyArray<AiEvaluationBreakdownRow>) =>
	Section(h, "Where it runs", rows.length, [
		ToolTable(h, { hasShrinkingLanes: true }).children(
			ToolTableHead(h).children(
				Th(h, { label: "Service", width: columnClass({ min: "0" }) }),
				Th(h, { label: "Environment", width: "w-32 shrink-0", hidden: NARROW }),
				Th(h, { label: "Scores", width: "w-20 shrink-0", align: "right" }),
				Th(h, { label: "Pass rate", width: "w-20 shrink-0", align: "right" }),
				Th(h, { label: "Mean score", width: "w-24 shrink-0", align: "right", hidden: NARROW }),
			),
			ToolTableBody(h, { isWaiting: false }).children(
				Arr.map(rows, (row) =>
					ToolTableRow(h, {})
						.key(`${row.serviceName}:${row.deploymentEnv}`)
						.children(BreakdownCells(h, row)),
				),
			),
		),
	])

export const ScoresTable = <M>(
	h: Html.H<M>,
	options: Readonly<{
		scores: ReadonlyArray<AiEvaluationScore>
		/** Every score of the window the list is cut from. */
		total: number
		isFailingOnly: boolean
		isWaiting: boolean
		timeZone: string
	}>,
) =>
	Section(h, "Latest scores", options.total, [
		ToolTable(h, { hasShrinkingLanes: true }).children(
			ToolTableHead(h).children(
				// Time, Session and Trace hide on a phone, so the explanation keeps its room.
				Th(h, { label: "Time", width: "w-32 shrink-0", hidden: NARROW }),
				Th(h, { label: "Verdict", width: "w-16 shrink-0" }),
				Th(h, { label: "Score", width: "w-36 shrink-0" }),
				Th(h, { label: "Explanation", width: columnClass({ min: "0" }) }),
				Th(h, { label: "Session", width: "w-28 shrink-0", hidden: NARROW }),
				Th(h, { label: "Trace", width: "w-24 shrink-0", hidden: NARROW }),
			),
			ToolTableBody(h, { isWaiting: options.isWaiting }).children(
				options.scores.length === 0
					? Typography(h, {
							size: "xs",
							tone: "muted",
							as: "p",
							className: "py-8 text-center",
						}).children(
							options.isFailingOnly
								? "No failing scores in this window"
								: "No scores in this window",
						)
					: Arr.map(options.scores, (score) =>
							ToolTableRow(h, {})
								.key(`${score.spanId}:${score.timestamp}:${score.source}`)
								.children(ScoreCells(h, score, options.timeZone)),
						),
			),
		),
		...(options.scores.length < options.total
			? [
					ToolTableFooter(
						h,
						// Failing and other scores are read apart, so together they are not simply the newest.
						`${formatNumber(options.scores.length)} of ${formatNumber(options.total)}, ${options.isFailingOnly ? "newest first" : "the newest failing and the newest others"}`,
						"· a shorter time range reaches the rest",
					),
				]
			: []),
	])
