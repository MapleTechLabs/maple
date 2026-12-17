// The evals pages' shared readings of a score set: pass rate, mean, a score's verdict tone.
import * as Num from "effect/Number"
import type { AiEvaluationMeasures, AiEvaluationScore } from "@maple/domain/http"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-client"
import { formatNumber, formatPercentColumn } from "@maple/ui/lib/format"
import type { Tone } from "@maple/ui/lib/tone"
import type { TypographyTone } from "@maple/views/kit/Typography"
import { Option } from "effect"

/** How close to now a window must end for its scores read to run to now. */
const LIVE_WINDOW_SLACK_MS = 3_600_000

/**
 * The window the evals pages read scores over. A preset window (like "Last 1 week", whose end the
 * frame snaps down for the cache) reads to now: scores are written as they happen, so the snapped
 * end hid the newest ones until a Reload. A range the user set with an end keeps that end.
 */
export const scoresWindow = (
	window: { readonly startTime: string; readonly endTime: string },
	nowMs: number,
	search: { readonly endTime?: string | undefined },
): { readonly startTime: string; readonly endTime: string } => {
	const endMs = parseWarehouseDateTime(window.endTime)
	return search.endTime === undefined &&
		Number.isFinite(endMs) &&
		endMs <= nowMs &&
		Num.subtract(nowMs, endMs) < LIVE_WINDOW_SLACK_MS
		? { startTime: window.startTime, endTime: formatWarehouseDateTime(nowMs) }
		: window
}

/** An empty cell: no verdicts, or no numeric values. */
export const NO_VALUE = "-"

/** `pass / (pass + fail)`, absent when nothing in the set carried a verdict. */
export const passRateOf = (measures: AiEvaluationMeasures): number | undefined => {
	const decided = Num.sum(measures.passCount, measures.failCount)
	return decided === 0 ? undefined : Num.divideUnsafe(measures.passCount, decided)
}

export const passRateLabel = (measures: AiEvaluationMeasures): string => {
	const rate = passRateOf(measures)
	return rate === undefined ? NO_VALUE : formatPercentColumn(rate)
}

/** The mean of the numeric scores, two decimals; absent when none had a value. */
export const meanScoreLabel = (measures: AiEvaluationMeasures): string =>
	measures.valueCount > 0 ? measures.avgValue.toFixed(2) : NO_VALUE

/** A pass rate's text tone: below 50% reads as failing, below 90% as a warning. */
export const passRateTone = (measures: AiEvaluationMeasures): TypographyTone => {
	const rate = passRateOf(measures)
	if (rate === undefined) return "subtle"
	return rate < 0.5 ? "error" : rate < 0.9 ? "warning" : "foreground"
}

export const verdictTone = (score: Pick<AiEvaluationScore, "verdict" | "errorType">): Tone =>
	score.errorType !== ""
		? "warn"
		: score.verdict === "fail"
			? "crit"
			: score.verdict === "pass"
				? "ok"
				: "neutral"

/** What a score says: its value and label, or the evaluation's own failure. */
export const scoreText = (score: Pick<AiEvaluationScore, "value" | "label" | "errorType">): string => {
	if (score.errorType !== "") return `Eval error: ${score.errorType}`
	const value = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(score.value), formatNumber))
	if (value !== undefined && score.label !== "") return `${value} (${score.label})`
	return value ?? (score.label === "" ? NO_VALUE : score.label)
}
