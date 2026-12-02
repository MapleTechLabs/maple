/** The Tool page's states, as answers both page versions are drawn from (the lab's synthetic week). */
import { Array as Arr, Option, Schema } from "effect"
import { AiSessionListItem } from "@maple/domain/http"
import { buildToolCells, toolFixtureFacets } from "../../../../lab/agent-tools-fixture"
import {
	buildToolDetailFixture,
	buildToolErrorDetailFixture,
	buildToolErrorsFixture,
} from "../../../../lab/agent-tools-detail-fixture"
import type { ErrorDetail } from "../../../../page/agent-sessions/tool/error-modal-model"
import type { TotalsResult } from "../../../../page/kit/tools/model"
import type { AgentSessionToolSearch } from "../../../../route/search"
import { failure } from "../evals/states"
import { TOOLS_NOW, TOOLS_WINDOW } from "../tools/states"

export { failure, TOOLS_NOW as TOOL_NOW, TOOLS_WINDOW as TOOL_WINDOW }

const cells = buildToolCells(TOOLS_NOW)
const decodeSessions = Schema.decodeUnknownOption(Schema.Array(AiSessionListItem))

export type ToolFilters = Readonly<{
	service?: string | undefined
	env?: string | undefined
	model?: string | undefined
}>

/** The fixture's reading of one tool under the toolbar's filters. */
export const toolFixtureOf = (tool: string, filters: ToolFilters) =>
	buildToolDetailFixture(
		tool,
		{ service: filters.service, env: filters.env, model: filters.model },
		TOOLS_NOW,
		cells,
	)

export const toolTotalsOf = (tool: string, filters: ToolFilters): TotalsResult => {
	const fixture = toolFixtureOf(tool, filters)
	return {
		current: fixture.totals,
		previous: undefined,
		allSessions: 0,
		firstSeen: fixture.firstSeen,
		lastSeen: fixture.lastSeen,
		description: fixture.description,
	}
}

export const toolSessionsOf = (
	tool: string,
	filters: ToolFilters,
): ReadonlyArray<typeof AiSessionListItem.Type> =>
	Option.getOrElse(decodeSessions(toolFixtureOf(tool, filters).sessions), () => [])

export const toolErrorsOf = (tool: string) => buildToolErrorsFixture(tool, TOOLS_NOW)

export const TOOL_FACETS = { vendors: [], agents: [], tools: [], ...toolFixtureFacets(cells) }

const errorRowOf = (tool: string, fingerprint: string) =>
	Arr.findFirst(toolErrorsOf(tool), (row) => row.fingerprint === fingerprint)

/** One open group's facts. */
export const errorDetailOf = (tool: string, fingerprint: string): ErrorDetail | undefined =>
	Option.getOrUndefined(
		Option.map(
			errorRowOf(tool, fingerprint),
			(row) => buildToolErrorDetailFixture(tool, row, { pages: 1 }).detail,
		),
	)

/** The first page of an open group's samples, narrowed as the URL says. */
export const errorSamplesOf = (
	tool: string,
	fingerprint: string,
	narrowing: Readonly<{ session: string | undefined; variant: string | undefined }>,
) =>
	Option.match(errorRowOf(tool, fingerprint), {
		onNone: () => ({ occurrences: [], nextCursor: undefined }),
		onSome: (row) => ({
			occurrences: buildToolErrorDetailFixture(tool, row, { ...narrowing, pages: 1 }).occurrences,
			nextCursor: undefined,
		}),
	})

export type ToolAnswers = Readonly<{
	tool?: string | undefined
	search?: typeof AgentSessionToolSearch.Type | undefined
	/** The page's reads answer from the fixture; absent keeps them loading. */
	reads?: "fixture" | "failed" | "errors-failed" | "sessions-failed" | undefined
	/** The open group's reads: answered unless "pending". */
	modal?: "pending" | undefined
	isChartReady?: boolean | undefined
	/** Errors table sort clicks, in order. */
	sorts?: ReadonlyArray<string> | undefined
	isErrorsExpanded?: boolean | undefined
}>

const loaded = { reads: "fixture", isChartReady: true } as const
const FIRST_ERROR = toolErrorsOf("submit_candidate")[0]?.fingerprint ?? ""
/** A session the first group failed in: the modal narrows its samples to it. */
const FIRST_SESSION = errorSamplesOf("submit_candidate", FIRST_ERROR, {
	session: undefined,
	variant: undefined,
}).occurrences[0]?.sessionId

export const TOOL_STATES: ReadonlyArray<readonly [string, ToolAnswers]> = [
	["loading", {}],
	["failed", { reads: "failed", isChartReady: true }],
	["charts-loading", { reads: "fixture" }],
	["loaded", loaded],
	["query-data", { ...loaded, tool: "query_data" }],
	["sandbox-exec", { ...loaded, tool: "sandbox_exec" }],
	["grep", { ...loaded, tool: "grep" }],
	["errors-failed", { reads: "errors-failed", isChartReady: true }],
	["sessions-failed", { reads: "sessions-failed", isChartReady: true }],
	["failing", { ...loaded, search: { failing: true } }],
	["model-scoped", { ...loaded, search: { model: "claude-sonnet-5" } }],
	["errors-sorted", { ...loaded, sorts: ["sessions"] }],
	["modal", { ...loaded, search: { error: FIRST_ERROR } }],
	["modal-loading", { ...loaded, search: { error: FIRST_ERROR }, modal: "pending" }],
	["modal-session", { ...loaded, search: { error: FIRST_ERROR, session: FIRST_SESSION } }],
	[
		"custom-range",
		{ ...loaded, search: { startTime: TOOLS_WINDOW.startTime, endTime: TOOLS_WINDOW.endTime } },
	],
]
