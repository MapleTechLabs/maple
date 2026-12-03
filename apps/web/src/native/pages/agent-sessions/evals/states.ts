/** The Evals tab's states, as answers both page versions are drawn from. */
import type { AiEvaluatorSummary } from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { EVALS_WINDOW, EVALUATORS } from "../../../../lab/agent-evals-fixture"
import type { AgentSessionEvalsSearch } from "../../../../route/search"

/** A read's answer: its value, or its failure. */
export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }>

export const failure = toLoadFailure(new Error("The warehouse is down"))

export type EvalsAnswers = Readonly<{
	search?: typeof AgentSessionEvalsSearch.Type | undefined
	/** The evaluators read; absent keeps it loading. */
	evaluators?: Answer<ReadonlyArray<AiEvaluatorSummary>> | undefined
}>

/** One evaluator with no verdicts and no values: its pass rate and mean read as a dash. */
const LABELS_ONLY: AiEvaluatorSummary = {
	name: "labels_only",
	scoreCount: 10,
	passCount: 0,
	failCount: 0,
	valueCount: 0,
	avgValue: 0,
	errorCount: 0,
	traceCount: 9,
	filterablePassCount: 0,
	filterableFailCount: 0,
	sources: [],
	annotatorKinds: ["llm"],
	lastSeen: EVALS_WINDOW.endTime,
}

const loaded = { ok: [...EVALUATORS, LABELS_ONLY] } as const

export const EVALS_STATES: ReadonlyArray<readonly [string, EvalsAnswers]> = [
	["loading", {}],
	["failed", { evaluators: { failed: failure } }],
	["empty", { evaluators: { ok: [] } }],
	["loaded", { evaluators: loaded }],
	["preset", { search: { timePreset: "1d" }, evaluators: loaded }],
	[
		"custom-range",
		{
			search: { startTime: EVALS_WINDOW.startTime, endTime: EVALS_WINDOW.endTime },
			evaluators: loaded,
		},
	],
]
