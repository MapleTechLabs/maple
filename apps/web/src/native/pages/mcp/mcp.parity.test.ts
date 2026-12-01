// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit MCP hub drew
// (`__parity__/<route>-<state>.html`, from `mcp.baseline.test.ts`).
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { McpServersSearch } from "../../../route/search"
import { SERVERS } from "./fixture-data"
import { type McpAnswers, mcpFixtureContext, mcpFixtureLayer } from "./fixtures"
import { McpServersPageNoDeps } from "./McpServersPage"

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
