// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit MCP hub drew
// (`__parity__/<route>-<state>.html`, from `mcp.baseline.test.ts`).
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { McpServersSearch } from "../../../route/search"
import { OVERVIEW, QUIET_OVERVIEW, SERVERS, TOOL } from "./fixture-data"
import { type McpAnswers, mcpFixtureContext, mcpFixtureLayer } from "./fixtures"
import { McpServerPageNoDeps } from "./McpServerPage"
import { McpServersPageNoDeps } from "./McpServersPage"
import { McpToolPageNoDeps } from "./McpToolPage"

const failure = toLoadFailure(new Error("The warehouse is unreachable"))

/** The Foldkit hub's HTML per state, as `mcp.baseline.test.ts` wrote it. */
const BASELINES: Readonly<Record<string, string>> = import.meta.glob("./__parity__/*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

const baseline = (state: string) => BASELINES[`./__parity__/${state}.html`] ?? ""

type Search = typeof McpServersSearch.Type

const CUSTOM = { startTime: "2026-10-30 00:00:00", endTime: "2026-11-01 00:00:00" }
const LOADED: McpAnswers = { servers: () => Effect.succeed({ servers: SERVERS }) }

const serversHtml = (search: Search, answers: McpAnswers) =>
	componentHtml(
		McpServersPageNoDeps,
		{ search, ...mcpFixtureContext("org_parity") },
		mcpFixtureLayer(answers),
	)

/** `servers-resolving` (the window not yet read) draws as `servers-loading`: both are the skeleton. */
const SERVERS_STATES: ReadonlyArray<readonly [string, Search, McpAnswers]> = [
	["servers-loading", {}, {}],
	["servers-failed", {}, { servers: () => Effect.fail(failure) }],
	["servers-empty", {}, { servers: () => Effect.succeed({ servers: [] }) }],
	["servers-charts-loading", {}, { ...LOADED, charts: "pending" }],
	["servers-charts-failed", {}, { ...LOADED, charts: "failed" }],
	["servers-loaded", {}, LOADED],
	["servers-custom-range", CUSTOM, LOADED],
	["servers-preset-week", { timePreset: "1w" }, LOADED],
]

describe("MCP servers parity", () => {
	it.each(SERVERS_STATES)("%s matches the Foldkit page", async (state, search, answers) => {
		expect(firstDifference(baseline(state), await serversHtml(search, answers))).toBeNull()
	})
})

const serverHtml = (search: Search, answers: McpAnswers) =>
	componentHtml(
		McpServerPageNoDeps,
		{ service: "maple-ai", search, ...mcpFixtureContext("org_parity") },
		mcpFixtureLayer(answers),
	)

const overview = (value: typeof OVERVIEW): McpAnswers => ({ overview: () => Effect.succeed(value) })

const SERVER_STATES: ReadonlyArray<readonly [string, Search, McpAnswers]> = [
	["server-loading", {}, {}],
	["server-failed", {}, { overview: () => Effect.fail(failure) }],
	["server-quiet", {}, overview(QUIET_OVERVIEW)],
	["server-loaded", {}, overview(OVERVIEW)],
	["server-error-rate", { metric: "error_rate" }, overview(OVERVIEW)],
	["server-duration-p50", { metric: "duration", percentile: "p50" }, overview(OVERVIEW)],
	["server-clients", { metric: "clients" }, overview(OVERVIEW)],
	["server-client-info", { identity: "info" }, overview(OVERVIEW)],
	[
		"server-filtered",
		{ client: "curl", kind: "script", failing: true, q: "sql" },
		overview({ ...OVERVIEW, tools: [] }),
	],
]

describe("MCP server parity", () => {
	it.each(SERVER_STATES)("%s matches the Foldkit page", async (state, search, answers) => {
		expect(firstDifference(baseline(state), await serverHtml(search, answers))).toBeNull()
	})
})

const toolHtml = (search: Search, answers: McpAnswers) =>
	componentHtml(
		McpToolPageNoDeps,
		{ service: "maple-ai", tool: "run_sql", search, ...mcpFixtureContext("org_parity") },
		mcpFixtureLayer(answers),
	)

const TOOL_STATES: ReadonlyArray<readonly [string, Search, McpAnswers]> = [
	["tool-loading", {}, {}],
	["tool-failed", {}, { tool: () => Effect.fail(failure) }],
	["tool-loaded", {}, { tool: () => Effect.succeed(TOOL) }],
	["tool-failed-calls", { calls: "failed", percentile: "p95" }, { tool: () => Effect.succeed(TOOL) }],
]

describe("MCP tool parity", () => {
	it.each(TOOL_STATES)("%s matches the Foldkit page", async (state, search, answers) => {
		expect(firstDifference(baseline(state), await toolHtml(search, answers))).toBeNull()
	})
})
