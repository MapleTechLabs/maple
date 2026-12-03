// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Evals tab's table: every evaluator in the window, most scores first, each a link to its page. */
import type { Html } from "@effect/ui/html"
import type { AiEvaluatorSummary } from "@maple/domain/http"
import { formatNumber } from "@maple/ui/lib/format"
import { columnClass } from "@maple/views/ui/column.helpers"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Order } from "effect"
import { AppRoute, hrefOf } from "../../../../route"
import { RelativeTime } from "../../../kit/RelativeTime"
import { Th, ToolTable, ToolTableBody, ToolTableHead, ToolTableRow } from "../../../kit/ToolTable"
import { meanScoreLabel, NO_VALUE, passRateLabel, passRateTone } from "../evals-data"
import type { TimeSearch } from "../Parts"

export type EvaluatorsTableInputs = Readonly<{
	rows: ReadonlyArray<AiEvaluatorSummary>
	search: TimeSearch
	nowMs: number
	timeZone: string
	isWaiting: boolean
}>

const NARROW = "hidden @min-[720px]/panel:flex"
const WIDE = "hidden @min-[900px]/panel:flex"

const Head = <M>(h: Html.H<M>) =>
	ToolTableHead(h).children(
		Th(h, { label: "Evaluator", width: columnClass({ min: "0" }) }),
		Th(h, { label: "Scores", width: "w-20 shrink-0", align: "right" }),
		Th(h, { label: "Pass rate", width: "w-20 shrink-0", align: "right" }),
		Th(h, { label: "Mean score", width: "w-24 shrink-0", align: "right", hidden: NARROW }),
		Th(h, { label: "Eval errors", width: "w-24 shrink-0", align: "right", hidden: NARROW }),
		Th(h, { label: "Traces", width: "w-20 shrink-0", align: "right", hidden: NARROW }),
		Th(h, { label: "Sources", width: "w-36 shrink-0", hidden: WIDE }),
		Th(h, { label: "Last seen", width: "w-24 shrink-0", align: "right", hidden: NARROW }),
		h.span.attrs({ "aria-hidden": "true", class: "w-3.5 shrink-0" }),
	)

const Figure = <M>(h: Html.H<M>, value: string, className: string) =>
	Typography(h, { size: "xs", numeric: true, align: "right", tone: "muted", className }).children(value)

const Cells = <M>(h: Html.H<M>, row: AiEvaluatorSummary, inputs: EvaluatorsTableInputs) => [
	Typography(h, { size: "xs", mono: true, tone: "foreground", truncate: true, className: "min-w-0 flex-1" })
		.attr("title", row.name)
		.children(row.name),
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
	Figure(h, meanScoreLabel(row), "hidden w-24 shrink-0 @min-[720px]/panel:block"),
	Typography(h, {
		size: "xs",
		numeric: true,
		align: "right",
		tone: row.errorCount > 0 ? "warning" : "subtle",
		className: "hidden w-24 shrink-0 @min-[720px]/panel:block",
	}).children(formatNumber(row.errorCount)),
	Figure(h, formatNumber(row.traceCount), "hidden w-20 shrink-0 @min-[720px]/panel:block"),
	Typography(h, {
		size: "2xs",
		mono: true,
		tone: "muted",
		truncate: true,
		className: "hidden w-36 shrink-0 @min-[900px]/panel:block",
	}).children(row.sources.length === 0 ? NO_VALUE : Arr.join(row.sources, ", ")),
	RelativeTime(h, {
		value: row.lastSeen,
		variant: "orDate",
		nowMs: inputs.nowMs,
		timeZone: inputs.timeZone,
		className:
			"hidden w-24 shrink-0 text-right text-2xs tabular-nums text-foreground-subtle @min-[720px]/panel:block",
	}),
	HStack(h, { justify: "end", as: "span", className: "w-3.5 shrink-0 text-foreground-subtle" }).children(
		Icon(h, "ChevronRightIcon", { size: 14 }).attr("aria-hidden", "true"),
	),
]

const byScoresDesc = Order.flip(Order.mapInput(Order.Number, (row: AiEvaluatorSummary) => row.scoreCount))

/** Every evaluator in the window, most scores first; each row opens its detail page. */
export const EvaluatorsTable = <M>(h: Html.H<M>, inputs: EvaluatorsTableInputs) =>
	h.section
		.attrs({ "aria-label": "Evaluators", class: "@container/panel min-w-0 px-6 pt-5 pb-6" })
		.children(
			HStack(h, { gap: "2.5", align: "baseline", className: "pb-3 font-mono" }).children(
				Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children("Evaluators"),
				Typography(h, { size: "2xs", tone: "subtle", numeric: true }).children(
					formatNumber(inputs.rows.length),
				),
			),
			ToolTable(h, { hasShrinkingLanes: true }).children(
				Head(h),
				ToolTableBody(h, { isWaiting: inputs.isWaiting }).children(
					Arr.map(Arr.sort(inputs.rows, byScoresDesc), (row) =>
						ToolTableRow(h, {
							href: hrefOf(
								AppRoute.AgentSessionEvaluator({
									name: row.name,
									search: {
										startTime: inputs.search.startTime,
										endTime: inputs.search.endTime,
										timePreset: inputs.search.timePreset,
									},
								}),
							),
						})
							.key(row.name)
							.children(Cells(h, row, inputs)),
					),
				),
			),
		)
