// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import * as Policy from "@maple/domain/policy"
import { createdMcpKey, MCP_NOW, mcpConnections, mcpTools } from "./fixture-wire"
import { type McpAnswers, mcpFixtureLayer, mcpFixtureProps, seededMcpPage } from "./fixtures"
import { McpTab, type McpTabModel } from "./McpTab"

const FAILURE = toLoadFailure(new Error("The API is down"))
const LOADED: McpAnswers = {
	connections: Effect.succeed(mcpConnections()),
	tools: Effect.succeed(mcpTools()),
}

const html = (answers: McpAnswers, seed: Partial<McpTabModel> = {}) =>
	componentHtml(seededMcpPage(seed), mcpFixtureProps("org_parity"), mcpFixtureLayer(answers))

const STATES: ReadonlyArray<readonly [string, McpAnswers, Partial<McpTabModel>]> = [
	["loading", { connections: null, tools: null }, {}],
	["loaded", LOADED, {}],
	["failed", { connections: Effect.fail(FAILURE), tools: Effect.fail(FAILURE) }, {}],
	["empty", { connections: Effect.succeed([]), tools: Effect.succeed([]) }, {}],
	["client-cursor", LOADED, { client: "cursor" }],
	["client-windsurf", LOADED, { client: "windsurf" }],
	["client-other", LOADED, { client: "other" }],
	["tools-search", LOADED, { toolSearch: "error" }],
	["tools-search-miss", LOADED, { toolSearch: "zzz" }],
	["tools-flipped", LOADED, { flippedGroups: ["errors", "logs"], expandedGroups: ["errors"] }],
	["revoke-open", LOADED, { revoking: mcpConnections()[0] ?? null, isRevokeOpen: true }],
	["create-key-open", LOADED, { isCreateKeyOpen: true }],
	["key-in-snippets", LOADED, { createdSecret: createdMcpKey().secret }],
]

beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("/mcp page parity", () => {
	// The tab alone, for a viewer who sees only their own clients (the page holds every permission).
	it("member tab", async () => {
		await expect(
			await componentHtml(
				McpTab,
				{
					orgId: "org_parity",
					grants: Policy.grantsOf(["org:member"]),
					nowMs: MCP_NOW,
					timeZone: "UTC",
				},
				mcpFixtureLayer(LOADED),
			),
		).toMatchFileSnapshot("__parity__/member-tab.html")
	})

	it.each(STATES)("%s", async (name, answers, seed) => {
		await expect(await html(answers, seed)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
