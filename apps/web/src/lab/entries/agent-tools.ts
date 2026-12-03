// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { defineNativePage } from "../../native/island"
import { agentToolsPageSpec } from "../../native/pages/agent-sessions"
import { agentIslandLayers } from "../../native/pages/agent-sessions/fixtures"
import { toolsAgentAnswers } from "../../native/pages/agent-sessions/tools/fixture-answers"
import { NO_TRACES, type ToolsAnswers } from "../../native/pages/agent-sessions/tools/states"
import { ToolsPageNoDeps } from "../../native/pages/agent-sessions/tools/ToolsPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/agent-tools?item=<state>`: the Tools tab (Effect UI) inside the real shell, over the synthetic
// week: a dominant tool that never fails, one that fails half the time, a p95 thirty times its p50,
// and a tool that regresses through the back half. Its filters, tiles and chips write the URL.

const ITEMS = ["loaded", "no-tools", "series-failed", "breakdowns-failed", "loading", "failed"] as const
type Item = (typeof ITEMS)[number]

const answersOf = (item: Item): ToolsAnswers => {
	switch (item) {
		case "loaded":
			return { reads: "fixture", isChartReady: true }
		case "no-tools":
			return { reads: "no-tools", isChartReady: true, presence: NO_TRACES }
		case "loading":
			return {}
		default:
			return { reads: item, isChartReady: true }
	}
}

export const lab = nativeShellLab("Agent tools", {
	path: "/lab/agent-tools",
	items: ITEMS,
	route: AppRoute.AgentSessionTools({ search: {} }),
	orgId: "org_lab_agent_tools",
	page: (item) =>
		defineNativePage(
			"AgentSessionTools",
			ToolsPageNoDeps.pipe(Component.provide(agentIslandLayers(toolsAgentAnswers(answersOf(item))))),
			agentToolsPageSpec,
		),
})
