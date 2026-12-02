// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { defineNativePage } from "../../native/island"
import { agentToolPageSpec } from "../../native/pages/agent-sessions"
import { agentIslandLayers } from "../../native/pages/agent-sessions/fixtures"
import { toolAgentAnswers } from "../../native/pages/agent-sessions/tool/fixture-answers"
import type { ToolAnswers } from "../../native/pages/agent-sessions/tool/states"
import { ToolPageNoDeps } from "../../native/pages/agent-sessions/tool/ToolPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/agent-tool?item=<state>`: submit_candidate's page (Effect UI) inside the real shell over the
// synthetic week. An error row opens its group in the modal through the URL; ↑/↓ and j/k step it.

const ITEMS = ["loaded", "errors-failed", "sessions-failed", "loading", "failed"] as const
type Item = (typeof ITEMS)[number]

const answersOf = (item: Item): ToolAnswers => {
	switch (item) {
		case "loading":
			return {}
		case "failed":
		case "errors-failed":
		case "sessions-failed":
			return { reads: item, isChartReady: true }
		default:
			return { reads: "fixture", isChartReady: true }
	}
}

export const lab = nativeShellLab("Agent tool", {
	path: "/lab/agent-tool",
	items: ITEMS,
	route: AppRoute.AgentSessionTool({ toolName: "submit_candidate", search: {} }),
	orgId: "org_lab_agent_tools",
	page: (item) =>
		defineNativePage(
			"AgentSessionTool",
			ToolPageNoDeps.pipe(Component.provide(agentIslandLayers(toolAgentAnswers(answersOf(item))))),
			agentToolPageSpec,
		),
})
