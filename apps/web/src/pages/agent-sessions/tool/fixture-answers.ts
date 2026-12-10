// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Tool page's reads answered from its states' fixture, for the parity test, stories and the lab. */
import { Effect } from "effect"
import type { AgentAnswers } from "../fixtures"
import {
	errorDetailOf,
	errorSamplesOf,
	failure,
	TOOL_FACETS,
	type ToolAnswers,
	toolErrorsOf,
	toolFixtureOf,
	toolSessionsOf,
	toolTotalsOf,
} from "./states"

const answer = <A>(isFailed: boolean, value: () => A) =>
	isFailed ? Effect.fail(failure) : Effect.sync(value)

/** Every read the page makes for one state; reads absent stay loading. */
export const toolAgentAnswers = (answers: ToolAnswers): AgentAnswers => {
	const mode = answers.reads
	const isChartReady = answers.isChartReady === true
	if (mode === undefined) return { isChartReady }
	const modalPending = answers.modal === "pending"
	return {
		isChartReady,
		toolSeries: ({ selection }) =>
			Effect.succeed({
				data: toolFixtureOf(selection.tool ?? "", selection).series,
				seriesKind: "none" as const,
			}),
		toolCurrentTotals: ({ selection }) =>
			answer(mode === "failed", () => toolTotalsOf(selection.tool ?? "", selection)),
		toolErrors: ({ selection }) =>
			answer(mode === "errors-failed", () => ({ data: toolErrorsOf(selection.tool ?? "") })),
		toolSessions: ({ input }) =>
			answer(mode === "sessions-failed", () => ({ data: toolSessionsOf(input.tool, input) })),
		facets: () => Effect.succeed(TOOL_FACETS),
		errorDetail: ({ selection, fingerprint }) => {
			const detail = errorDetailOf(selection.tool ?? "", fingerprint)
			return modalPending || detail === undefined ? Effect.never : Effect.succeed(detail)
		},
		errorSamples: ({ selection, fingerprint, session, variant }) =>
			modalPending
				? Effect.never
				: Effect.succeed(errorSamplesOf(selection.tool ?? "", fingerprint, { session, variant })),
	}
}
