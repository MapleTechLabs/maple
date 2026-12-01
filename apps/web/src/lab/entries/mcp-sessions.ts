// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { mcpSessionsPageSpec } from "../../native/pages/mcp"
import { NO_SESSIONS, QUIET_SESSIONS, SESSIONS } from "../../native/pages/mcp/fixture-data"
import { type McpAnswers, mcpIslandLayers } from "../../native/pages/mcp/fixtures"
import { McpSessionsPageNoDeps } from "../../native/pages/mcp/McpSessionsPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/mcp-sessions?item=<state>`: one MCP server's sessions (Effect UI) inside the real shell.

const ITEMS = ["sessions", "no-sessions", "quiet", "loading", "failed"] as const
type Item = (typeof ITEMS)[number]

const answersOf = (item: Item): McpAnswers => ({
	sessions:
		item === "loading"
			? () => Effect.never
			: item === "failed"
				? () => Effect.fail(toLoadFailure(new Error("The warehouse is down")))
				: () =>
						Effect.succeed(
							item === "quiet"
								? QUIET_SESSIONS
								: item === "no-sessions"
									? NO_SESSIONS
									: SESSIONS,
						),
})

export const lab = nativeShellLab("MCP sessions", {
	path: "/lab/mcp-sessions",
	items: ITEMS,
	route: AppRoute.McpServerSessions({ serviceName: "maple-ai", search: {} }),
	orgId: "org_lab_mcp",
	page: (item) =>
		defineNativePage(
			"McpServerSessions",
			McpSessionsPageNoDeps.pipe(Component.provide(mcpIslandLayers(answersOf(item)))),
			{
				...mcpSessionsPageSpec,
				props: (_route, envelope) => ({ service: "maple-ai", search: {}, ...envelope }),
			},
		),
})
