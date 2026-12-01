// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { mcpSessionPageSpec } from "../../native/pages/mcp"
import { SESSION, USER_SESSION } from "../../native/pages/mcp/fixture-data"
import { type McpAnswers, mcpIslandLayers } from "../../native/pages/mcp/fixtures"
import { McpSessionPageNoDeps } from "../../native/pages/mcp/McpSessionPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/mcp-session?item=<state>`: one MCP session's requests (Effect UI) inside the real shell.

const ITEMS = ["issued", "user", "not-found", "loading", "failed"] as const
type Item = (typeof ITEMS)[number]

const answersOf = (item: Item): McpAnswers => ({
	session:
		item === "loading"
			? () => Effect.never
			: item === "failed"
				? () => Effect.fail(toLoadFailure(new Error("The warehouse is down")))
				: () =>
						Effect.succeed(
							item === "user"
								? USER_SESSION
								: item === "not-found"
									? { ...SESSION, requests: [] }
									: SESSION,
						),
})

export const lab = nativeShellLab("MCP session", {
	path: "/lab/mcp-session",
	items: ITEMS,
	route: AppRoute.McpServerSession({ serviceName: "maple-ai", sessionId: "7f3c2a9e", search: {} }),
	orgId: "org_lab_mcp",
	page: (item) =>
		defineNativePage(
			"McpServerSession",
			McpSessionPageNoDeps.pipe(Component.provide(mcpIslandLayers(answersOf(item)))),
			{
				...mcpSessionPageSpec,
				props: (_route, envelope) => ({
					service: "maple-ai",
					sessionId: item === "user" ? USER_SESSION.sessionId : SESSION.sessionId,
					search: {},
					...envelope,
				}),
			},
		),
})
