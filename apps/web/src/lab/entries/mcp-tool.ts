// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { mcpToolPageSpec } from "../../native/pages/mcp"
import { TOOL } from "../../native/pages/mcp/fixture-data"
import { type McpAnswers, mcpIslandLayers } from "../../native/pages/mcp/fixtures"
import { McpToolPageNoDeps } from "../../native/pages/mcp/McpToolPage"
import { AppRoute } from "../../route"
import type { McpServersSearch } from "../../route/search"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/mcp-tool?item=<state>`: one MCP tool's page (Effect UI) inside the real shell.

const ITEMS = ["slowest", "failed", "no-failures", "loading", "error"] as const
type Item = (typeof ITEMS)[number]

const SEARCH = {
	slowest: {},
	failed: { calls: "failed" },
	"no-failures": {},
	loading: {},
	error: {},
} satisfies { readonly [K in Item]: typeof McpServersSearch.Type }

const answersOf = (item: Item): McpAnswers => ({
	tool:
		item === "loading"
			? () => Effect.never
			: item === "error"
				? () => Effect.fail(toLoadFailure(new Error("The warehouse is down")))
				: () =>
						Effect.succeed(
							item === "no-failures"
								? { ...TOOL, errors: 0, errorGroups: [], failed: [] }
								: TOOL,
						),
})

export const lab = nativeShellLab("MCP tool", {
	path: "/lab/mcp-tool",
	items: ITEMS,
	route: AppRoute.McpServerTool({ serviceName: "maple-ai", toolName: "run_sql", search: {} }),
	orgId: "org_lab_mcp",
	page: (item) =>
		defineNativePage(
			"McpServerTool",
			McpToolPageNoDeps.pipe(Component.provide(mcpIslandLayers(answersOf(item)))),
			{
				...mcpToolPageSpec,
				props: (_route, envelope) => ({
					service: "maple-ai",
					tool: "run_sql",
					search: SEARCH[item],
					...envelope,
				}),
			},
		),
})
