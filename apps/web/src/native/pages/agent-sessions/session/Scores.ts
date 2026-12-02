// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A session's Scores group (Effect UI): its eval scores, failing first, each opening its span. */
import type { Html } from "@effect/ui/html"
import type { AiEvaluationScore } from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import { Pressable } from "@maple/views/kit/Pressable"
import { VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { SectionHeading } from "../../../kit/SectionHeading"
import { scoreText, verdictTone } from "../evals-data"

const ROW_GRID = "grid grid-cols-[0.75rem_9.5rem_minmax(0,1fr)] items-baseline gap-x-3"

const ScoreCells = <M>(h: Html.H<M>, score: AiEvaluationScore) => [
	StatusDot(h, { tone: verdictTone(score), className: "translate-y-[-1px] justify-self-center" }),
	Typography(h, { size: "ui", truncate: true }).attr("title", score.name).children(score.name),
	VStack(h, { gap: "0.5", shrink: true }).children(
		Typography(h, { size: "xs", mono: true, tone: "foreground" }).children(scoreText(score)),
		score.explanation !== "" &&
			Typography(h, { size: "xs", tone: "muted", className: "line-clamp-2 font-prose" }).children(
				score.explanation,
			),
	),
]

/** A score row; one that grades a span opens it, a trace- or session-scope score has none to open. */
const ScoreRow = <M>(
	h: Html.H<M>,
	score: AiEvaluationScore,
	openSpanId: string | undefined,
	onSpan: (spanId: string | undefined) => M,
) => {
	const key = `${score.name}:${score.spanId}:${score.timestamp}`
	return score.spanId === ""
		? h.div
				.key(key)
				.class(cn(ROW_GRID, "w-full py-2"))
				.children(...ScoreCells(h, score))
		: Pressable(h, {
				className: cn(
					ROW_GRID,
					"w-full py-2 text-left hover:bg-surface-sunken active:bg-surface-sunken",
				),
			})
				.key(key)
				.attr("aria-haspopup", "dialog")
				.on("click", onSpan(openSpanId === score.spanId ? undefined : score.spanId))
				.children(...ScoreCells(h, score))
}

export type SessionScoresOptions<M> = Readonly<{
	scores: ReadonlyArray<AiEvaluationScore>
	/** The span open now: its row closes it. */
	openSpanId: string | undefined
	onSpan: (spanId: string | undefined) => M
}>

/** The scores, failing first; nothing when there are none. */
export const SessionScores = <M>(h: Html.H<M>, options: SessionScoresOptions<M>) => {
	if (options.scores.length === 0) return null
	const failing = Arr.filter(options.scores, (score) => score.verdict === "fail")
	const rest = Arr.filter(options.scores, (score) => score.verdict !== "fail")
	return VStack(h, { gap: "2", as: "section" }).children(
		SectionHeading(h, { variant: "eyebrow", as: "h3", title: "Scores", className: "mb-0" }),
		VStack(h, { className: "divide-y divide-border border-border border-y" }).children(
			...Arr.map([...failing, ...rest], (score) =>
				ScoreRow(h, score, options.openSpanId, options.onSpan),
			),
		),
	)
}
