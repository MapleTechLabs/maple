import type { Html, HtmlBuilder } from "foldkit/html"
import { empty, emptyDescription, emptyHeader, emptyTitle } from "@maple/views/ui/empty"
import { inlineCode } from "@maple/views/ui/inline-code"

export {
	meanScoreLabel,
	NO_VALUE,
	passRateLabel,
	passRateOf,
	passRateTone,
	scoresWindow,
	scoreText,
	verdictTone,
} from "../../../native/pages/agent-sessions/evals-data"

/** No scores in the window, and how they arrive. */
export const evalsEmptyState = <M>(h: HtmlBuilder<M>, title: string): Html =>
	empty(h, [
		emptyHeader(h, [
			emptyTitle(h, [title]),
			emptyDescription(h, [
				"Send scores as OpenTelemetry ",
				inlineCode(h, {}, ["gen_ai.evaluation.result"]),
				" events (a log record or span event on the graded span).",
			]),
		]),
	])
