// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { mcpServerPageSpec } from "../../native/pages/mcp"
import { OVERVIEW, QUIET_OVERVIEW } from "../../native/pages/mcp/fixture-data"
import { type McpAnswers, mcpIslandLayers } from "../../native/pages/mcp/fixtures"
import { McpServerPageNoDeps } from "../../native/pages/mcp/McpServerPage"
import { AppRoute } from "../../route"
import type { McpServersSearch } from "../../route/search"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/mcp-server?item=<state>`: one MCP server's tools page (Effect UI) inside the real shell.

const ITEMS = [
	"calls",
	"duration",
	"clients",
	"client-info",
	"filtered",
	"quiet",
	"loading",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

const SEARCH = {
	calls: {},
	duration: { metric: "duration", percentile: "p95" },
	clients: { metric: "clients" },
	"client-info": { identity: "info" },
	filtered: { client: "curl", failing: true, q: "zzz" },
	quiet: {},
	loading: {},
	failed: {},
} satisfies { readonly [K in Item]: typeof McpServersSearch.Type }

const answersOf = (item: Item): McpAnswers => ({
	overview:
		item === "loading"
			? () => Effect.never
			: item === "failed"
				? () => Effect.fail(toLoadFailure(new Error("The warehouse is down")))
				: () =>
						Effect.succeed(
							item === "quiet"
								? QUIET_OVERVIEW
								: item === "filtered"
									? { ...OVERVIEW, tools: [] }
									: OVERVIEW,
						),
})

export const lab = nativeShellLab("MCP server", {
	path: "/lab/mcp-server",
	items: ITEMS,
	route: AppRoute.McpServer({ serviceName: "maple-ai", search: {} }),
	orgId: "org_lab_mcp",
	page: (item) =>
		defineNativePage(
			"McpServer",
			McpServerPageNoDeps.pipe(Component.provide(mcpIslandLayers(answersOf(item)))),
			{
				...mcpServerPageSpec,
				props: (_route, envelope) => ({ service: "maple-ai", search: SEARCH[item], ...envelope }),
			},
		),
})
