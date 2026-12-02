/** The evaluator page's states, as answers both page versions are drawn from. */
import { Array as Arr } from "effect"
import { EVALS_WINDOW, FAITHFULNESS_DETAIL, FAITHFULNESS_FAILING } from "../../../../lab/agent-evals-fixture"
import type { EvaluatorDetail } from "../../../../page/agent-sessions/evaluator/model"
import type { AgentSessionEvaluatorSearch } from "../../../../route/search"
import { type Answer, failure } from "../evals/states"

export type EvaluatorAnswers = Readonly<{
	search?: typeof AgentSessionEvaluatorSearch.Type | undefined
	/** The evaluator's read; absent keeps it loading. */
	detail?: Answer<EvaluatorDetail> | undefined
}>

/** A purely numeric evaluator: no verdicts, so no pass-rate bars. */
const NUMERIC: EvaluatorDetail = {
	...FAITHFULNESS_DETAIL,
	series: Arr.map(FAITHFULNESS_DETAIL.series, (bucket) => ({ ...bucket, passCount: 0, failCount: 0 })),
}

export const EVALUATOR_STATES: ReadonlyArray<readonly [string, EvaluatorAnswers]> = [
	["loading", {}],
	["failed", { detail: { failed: failure } }],
	["no-scores", { detail: { ok: { series: [], breakdown: [], scores: [] } } }],
	["loaded", { detail: { ok: FAITHFULNESS_DETAIL } }],
	["failing", { search: { failing: true }, detail: { ok: FAITHFULNESS_FAILING } }],
	["failing-empty", { search: { failing: true }, detail: { ok: { ...FAITHFULNESS_FAILING, scores: [] } } }],
	["no-scores-listed", { detail: { ok: { ...FAITHFULNESS_DETAIL, scores: [] } } }],
	["numeric", { detail: { ok: NUMERIC } }],
	[
		"custom-range",
		{
			search: { startTime: EVALS_WINDOW.startTime, endTime: EVALS_WINDOW.endTime },
			detail: { ok: FAITHFULNESS_DETAIL },
		},
	],
]
