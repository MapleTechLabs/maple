// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One score's cells: when, verdict, value, explanation, and links to its session and trace. */
import type { Html } from "@effect/ui/html"
import type { AiEvaluationScore } from "@maple/domain/http"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { String as Str } from "effect"
import { AppRoute, hrefOf } from "../../../../route"
import { NO_VALUE, scoreText, verdictTone } from "../evals-data"

const verdictLabel = (verdict: string): string =>
	verdict === "pass" ? "Pass" : verdict === "fail" ? "Fail" : NO_VALUE

const Dash = <M>(h: Html.H<M>) => Typography(h, { tone: "subtle" }).children(NO_VALUE)

export const ScoreCells = <M>(h: Html.H<M>, score: AiEvaluationScore, timeZone: string) => [
	Timestamp(h, {
		value: score.timestamp,
		timeZone,
		className: "hidden w-32 shrink-0 font-mono text-2xs text-muted-foreground @min-[720px]/panel:block",
	}),
	HStack(h, { gap: "1.5", align: "center", as: "span", className: "w-16 shrink-0" }).children(
		StatusDot(h, { tone: verdictTone(score) }),
		Typography(h, { size: "xs", tone: "muted" }).children(verdictLabel(score.verdict)),
	),
	Typography(h, { size: "xs", mono: true, tone: "foreground", truncate: true, className: "w-36 shrink-0" })
		.attr("title", scoreText(score))
		.children(scoreText(score)),
	Typography(h, { size: "xs", tone: "muted", truncate: true, className: "min-w-0 flex-1" })
		.attr("title", score.explanation)
		.children(score.explanation === "" ? NO_VALUE : score.explanation),
	Typography(h, {
		size: "xs",
		truncate: true,
		className: "hidden w-28 shrink-0 @min-[720px]/panel:block",
	}).children(
		score.sessionId === undefined
			? Dash(h)
			: TextLink(h, {
					tone: "inherit",
					isMono: true,
					className: "block truncate",
					// No time bounds: a judge can score long after the session, and the session page
					// finds its own bounds.
					href: hrefOf(
						AppRoute.AgentSession({ sessionId: score.sessionId, search: { span: score.spanId } }),
					),
				}).children(score.sessionId),
	),
	Typography(h, {
		size: "2xs",
		truncate: true,
		className: "hidden w-24 shrink-0 @min-[720px]/panel:block",
	}).children(
		// A score written outside any trace (a session score from an offline job) links nowhere.
		score.traceId === ""
			? Dash(h)
			: TextLink(h, {
					tone: "muted",
					isMono: true,
					className: "block truncate",
					// No time hint: the score's time can be hours after the trace, outside the hint's reach.
					href: hrefOf(
						AppRoute.Trace({ traceId: score.traceId, search: { spanId: score.spanId } }),
					),
				}).children(Str.slice(0, 12)(score.traceId)),
	),
]
