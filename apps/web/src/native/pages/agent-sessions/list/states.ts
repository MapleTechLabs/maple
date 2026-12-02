/** The sessions list's states, as answers both page versions are drawn from (the lab's rows). */
import type { AiEvaluatorSummary, AiSessionDetailsItem } from "@maple/domain/http"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Array as Arr } from "effect"
import { resolveWindow } from "../../../../data/time-range"
import { EVALS_NOW_MS, EVALUATORS } from "../../../../lab/agent-evals-fixture"
import { buildRows } from "../../../../lab/agent-sessions-rows"
import type { DetectedModel } from "../../../../page/agent-sessions/kit/detected-models"
import type { Distributions, Facets, SessionRow } from "../../../../page/agent-sessions/list/model"
import type { AgentSessionsSearch } from "../../../../route/search"
import { failure } from "../evals/states"
import { toolsFixtureOf, toolsTotalsOf } from "../tools/states"
import { toolSelection } from "../../../../page/kit/tools/model"

export { failure }

export const LIST_NOW = EVALS_NOW_MS
/** The list's own week (unsnapped) and the tab counts' (snapped), in UTC. */
export const LIST_WINDOW = resolveWindow({ preset: "7d", snap: false, timeZone: "UTC" }, LIST_NOW)
export const LIST_TAB_WINDOW = resolveWindow({ preset: "7d", snap: true, timeZone: "UTC" }, LIST_NOW)

export const LIST_ROWS: ReadonlyArray<SessionRow> = buildRows(LIST_NOW)

/** A full first page (50 rows), so the list has a next page. */
export const FULL_PAGE: ReadonlyArray<SessionRow> = Arr.flatMap(Arr.range(0, 49), (index) => {
	const row = LIST_ROWS[index % LIST_ROWS.length]
	return row === undefined ? [] : [{ ...row, sessionId: `${row.sessionId}-${index}` }]
})

const countNames = (names: ReadonlyArray<string>) =>
	Arr.map(Arr.dedupe(names), (name) => ({ name, count: Arr.filter(names, (n) => n === name).length }))

export const LIST_FACETS: Facets = {
	vendors: countNames(Arr.map(LIST_ROWS, (row) => row.vendorId)),
	services: countNames(Arr.flatMap(LIST_ROWS, (row) => row.serviceNames)),
	environments: [
		{ name: "production", count: 5 },
		{ name: "staging", count: 1 },
	],
	models: countNames(Arr.flatMap(LIST_ROWS, (row) => row.models)),
	agents: countNames(Arr.flatMap(LIST_ROWS, (row) => row.agentNames)),
	tools: [
		{ name: "search_traces", count: 4 },
		{ name: "web_fetch", count: 2 },
	],
}

const spread = (floors: ReadonlyArray<number>, p50: number, p95: number) => ({
	buckets: Arr.map(floors, (floor, index) => ({ floor, count: 3 + ((index * 7) % 11) })),
	p50,
	p95,
})

export const LIST_DISTRIBUTIONS: Distributions = {
	durationMs: spread([1_000, 4_000, 16_000, 64_000, 256_000, 1_024_000], 18_000, 900_000),
	cost: spread([1, 2, 4, 8, 16], 2.1, 12),
	totalTokens: spread([1_024, 16_384, 262_144, 4_194_304], 40_000, 2_000_000),
	llmCalls: spread([1, 2, 4, 8, 16, 32, 64], 6, 48),
	toolCalls: spread([1, 4, 16, 64, 256, 1_024], 12, 400),
}

/** The tab counts: the Tools tab's fixture over the bare week (its sessions and its tools). */
export const TAB_SELECTION = toolSelection({}, LIST_TAB_WINDOW)
export const TAB_SESSIONS = toolsTotalsOf(TAB_SELECTION).allSessions
export const TAB_TOOLS = toolsFixtureOf(TAB_SELECTION).tools.length

/** Each row's details: every span of its traces, so the counts grow past the index's. */
export const detailsOf = (row: SessionRow): AiSessionDetailsItem => ({
	sessionId: row.sessionId,
	spanCount: row.spanCount + 12,
	errorSpanCount: row.errorSpanCount,
	serviceNames: [...row.serviceNames, "postgres"],
	startTime: row.startTime,
	endTime: row.endTime,
	durationMs: row.durationMs,
})

const anthropic = (model: string, displayName: string): DetectedModel => ({
	model,
	displayName,
	vendorSlug: "anthropic",
	vendorName: "Anthropic",
	brandColor: null,
	family: "claude",
})

/** What the catalog answers for the fixture's models; the rest stay unresolved. */
export const detectAnswer = (models: ReadonlyArray<string>): ReadonlyArray<DetectedModel> =>
	Arr.flatMap(models, (model) =>
		model === "claude-sonnet-5"
			? [anthropic(model, "Claude Sonnet 5")]
			: model === "claude-opus-5"
				? [anthropic(model, "Claude Opus 5")]
				: [],
	)

/** The evaluators with filterable verdicts, for the rail's evaluation section. */
export const LIST_EVALUATORS: ReadonlyArray<AiEvaluatorSummary> = EVALUATORS

/** No sessions in the window, and a week since the last trace. */
export const NO_TRACES: SignalPresences = {
	traces: { status: "present", lastSeenMs: LIST_NOW - 7 * 86_400_000 },
}
export const TRACES_ABSENT: SignalPresences = { traces: { status: "absent", lastSeenMs: null } }

export type ListAnswers = Readonly<{
	search?: typeof AgentSessionsSearch.Type | undefined
	/** The org is outside the `llmEvals` rollout. */
	isOutsideEvals?: boolean | undefined
	/** The list reads answer; absent keeps them loading. */
	reads?: "fixture" | "failed" | "empty" | "facets-failed" | "full" | undefined
	presence?: SignalPresences | undefined
	/** The table painted, so the rows' details were asked for (and answered). */
	isPainted?: boolean | undefined
	/** The list end came into view: the next page is out. */
	isLoadingMore?: boolean | undefined
}>

const loaded = { reads: "fixture", presence: NO_TRACES } as const

export const LIST_STATES: ReadonlyArray<readonly [string, ListAnswers]> = [
	["loading", {}],
	["failed", { reads: "failed", presence: NO_TRACES }],
	["facets-failed", { reads: "facets-failed", presence: NO_TRACES }],
	["empty-presence-loading", { reads: "empty" }],
	["empty", { reads: "empty", presence: NO_TRACES }],
	["empty-absent", { reads: "empty", presence: TRACES_ABSENT }],
	["empty-filtered", { reads: "empty", presence: NO_TRACES, search: { hasErrors: true } }],
	["loaded", loaded],
	["detailed", { ...loaded, isPainted: true }],
	["outside-evals", { ...loaded, isOutsideEvals: true }],
	[
		"filtered",
		{
			...loaded,
			search: {
				q: "wrun",
				services: ["maple-slack-agent"],
				models: ["claude-sonnet-5"],
				grouped: true,
				durationMin: 10,
				costMax: 5,
				evaluator: EVALUATORS[0]?.name,
				evaluatorVerdict: "fail",
			},
		},
	],
	["sorted", { ...loaded, search: { sortBy: "cost", sortDir: "asc" } }],
	["has-more", { reads: "full", presence: NO_TRACES }],
	["loading-more", { reads: "full", presence: NO_TRACES, isLoadingMore: true }],
]
