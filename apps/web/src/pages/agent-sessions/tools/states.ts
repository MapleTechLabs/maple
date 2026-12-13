/** The Tools tab's states, as answers both page versions are drawn from (the lab's synthetic week). */
import * as Num from "effect/Number"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import {
	buildToolAnalyticsFixture,
	buildToolCells,
	toolFixtureFacets,
} from "../../../lab/agent-tools-fixture"
import { EVALS_NOW_MS, EVALS_WINDOW } from "../../../lab/agent-evals-fixture"
import type { TotalsResult } from "../../../kit/tools/model"
import type { Selection } from "../../../kit/tools/reads"
import type { AgentSessionToolsSearch } from "../../../route/search"
import { failure } from "../evals/states"

export const TOOLS_NOW = EVALS_NOW_MS
export const TOOLS_WINDOW = EVALS_WINDOW

const cells = buildToolCells(TOOLS_NOW)

/** The fixture's reading of one selection, as each of the page's reads answers it. */
export const toolsFixtureOf = (selection: Selection) =>
	buildToolAnalyticsFixture(
		{
			q: selection.search,
			service: selection.service,
			env: selection.env,
			failing: selection.failingOnly,
			tool: selection.tool,
			model: selection.model,
		},
		TOOLS_NOW,
		cells,
	)

export const toolsTotalsOf = (selection: Selection): TotalsResult => {
	const data = toolsFixtureOf(selection)
	return {
		current: data.totals,
		previous: data.previousTotals,
		allSessions: data.allSessions,
		firstSeen: 0,
		lastSeen: 0,
		description: undefined,
	}
}

export const TOOLS_FACETS = { vendors: [], agents: [], tools: [], ...toolFixtureFacets(cells) }

/** No tool calls in the window, and a week since the last trace. */
export const NO_TRACES: SignalPresences = {
	traces: { status: "present", lastSeenMs: Num.subtract(TOOLS_NOW, Num.multiply(7, 86_400_000)) },
}

export type ToolsAnswers = Readonly<{
	search?: typeof AgentSessionToolsSearch.Type | undefined
	/** The page's reads answer from the fixture; absent keeps them loading. */
	reads?: "fixture" | "failed" | "no-tools" | "breakdowns-failed" | "series-failed" | undefined
	/** The chart chunk and theme colours have loaded. */
	isChartReady?: boolean | undefined
	presence?: SignalPresences | undefined
	/** Table sort clicks, in order. */
	sorts?: ReadonlyArray<string> | undefined
}>

export { failure }

const loaded = { reads: "fixture", isChartReady: true } as const

export const TOOLS_STATES: ReadonlyArray<readonly [string, ToolsAnswers]> = [
	["loading", {}],
	["failed", { reads: "failed", isChartReady: true }],
	["charts-loading", { reads: "fixture" }],
	["loaded", loaded],
	["no-tools", { reads: "no-tools", isChartReady: true, presence: NO_TRACES }],
	["breakdowns-failed", { reads: "breakdowns-failed", isChartReady: true }],
	["series-failed", { reads: "series-failed", isChartReady: true }],
	["failing", { ...loaded, search: { failing: true } }],
	["scoped", { ...loaded, search: { tool: "read_file", model: "claude-sonnet-5" } }],
	["searched", { ...loaded, search: { q: "file", service: "maple-slack-agent", env: "production" } }],
	["latency-p95", { ...loaded, search: { metric: "duration", percentile: "p95" } }],
	["errors-metric", { ...loaded, search: { metric: "error_rate" } }],
	["sorted", { ...loaded, sorts: ["errors"] }],
	["sorted-twice", { ...loaded, sorts: ["key", "key"] }],
	[
		"custom-range",
		{ ...loaded, search: { startTime: TOOLS_WINDOW.startTime, endTime: TOOLS_WINDOW.endTime } },
	],
]
