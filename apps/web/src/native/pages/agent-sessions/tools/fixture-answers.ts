// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Tools tab's reads answered from its states' fixture, for the parity test, stories and the lab. */
import { Effect } from "effect"
import type { AgentAnswers } from "../fixtures"
import { failure, TOOLS_FACETS, type ToolsAnswers, toolsFixtureOf, toolsTotalsOf } from "./states"

const answer = <A>(isFailed: boolean, value: () => A) =>
	isFailed ? Effect.fail(failure) : Effect.sync(value)

/** The page's seven reads and presence for one state; reads absent stay loading. */
export const toolsAgentAnswers = (answers: ToolsAnswers): AgentAnswers => {
	const mode = answers.reads
	const isChartReady = answers.isChartReady === true
	const presence =
		answers.presence === undefined ? {} : { presence: () => Effect.succeed(answers.presence ?? {}) }
	if (mode === undefined) return { isChartReady, ...presence }
	const isEmpty = mode === "no-tools"
	return {
		isChartReady,
		...presence,
		toolSeries: ({ selection, isScope }) =>
			answer(mode === "series-failed" && isScope, () => {
				const data = toolsFixtureOf(selection)
				return isScope
					? { data: isEmpty ? [] : data.scopeSeries, seriesKind: "none" as const }
					: { data: isEmpty ? [] : data.series, seriesKind: data.seriesKind }
			}),
		toolTotals: ({ selection }) => answer(mode === "failed", () => toolsTotalsOf(selection)),
		toolBreakdowns: ({ selection }) =>
			answer(mode === "breakdowns-failed", () => ({
				tools: isEmpty ? [] : toolsFixtureOf(selection).tools,
			})),
		facets: () => Effect.succeed(TOOLS_FACETS),
	}
}
