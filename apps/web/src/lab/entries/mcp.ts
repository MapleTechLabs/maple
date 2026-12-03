// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { mcpPageSpec } from "../../native/pages/settings/mcp"
import { createdMcpKey, mcpConnections, mcpTools } from "../../native/pages/settings/mcp/fixture-wire"
import { type McpAnswers, mcpIslandFixturePage } from "../../native/pages/settings/mcp/fixtures"
import type { McpTabModel } from "../../native/pages/settings/mcp/McpTab"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/mcp?item=<state>`: the MCP page (Effect UI) inside the real shell, over fixtures.

const ITEMS = ["loaded", "loading", "failed", "empty", "revoke", "create-key", "key-in-snippets"] as const
type Item = (typeof ITEMS)[number]

const LOADED: McpAnswers = {
	connections: Effect.succeed(mcpConnections()),
	tools: Effect.succeed(mcpTools()),
}
const FAILURE = toLoadFailure(new Error("The API is down"))

const stateOf = (item: Item): readonly [McpAnswers, Partial<McpTabModel>] => {
	switch (item) {
		case "loaded":
			return [LOADED, {}]
		case "loading":
			return [{ connections: null, tools: null }, {}]
		case "failed":
			return [{ connections: Effect.fail(FAILURE), tools: Effect.fail(FAILURE) }, {}]
		case "empty":
			return [{ connections: Effect.succeed([]), tools: Effect.succeed([]) }, {}]
		case "revoke":
			return [LOADED, { revoking: mcpConnections()[0] ?? null, isRevokeOpen: true }]
		case "create-key":
			return [LOADED, { isCreateKeyOpen: true }]
		case "key-in-snippets":
			return [LOADED, { createdSecret: createdMcpKey().secret }]
	}
}

export const lab = nativeShellLab("McpPage", {
	path: "/lab/mcp",
	items: ITEMS,
	route: AppRoute.Mcp(),
	orgId: "org_lab_mcp",
	page: (item) => {
		const [answers, seed] = stateOf(item)
		return defineNativePage("McpPage", mcpIslandFixturePage(answers, seed), mcpPageSpec)
	},
})
