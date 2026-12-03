// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { agentToolPageSpec } from "../../native/pages/agent-sessions"
import { agentIslandLayers } from "../../native/pages/agent-sessions/fixtures"
import { toolAgentAnswers } from "../../native/pages/agent-sessions/tool/fixture-answers"
import { TOOL_STATES, type ToolAnswers } from "../../native/pages/agent-sessions/tool/states"
import { ToolPageNoDeps } from "../../native/pages/agent-sessions/tool/ToolPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/agent-tool?item=<state>`: submit_candidate's page (Effect UI) inside the real shell over the
// synthetic week; "modal" opens its first error group, as the URL does.

const ITEMS = [
	"loaded",
	"modal",
	"modal-session",
	"errors-failed",
	"sessions-failed",
	"loading",
	"failed",
] as const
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

/** A modal item opens on the group (and session) its parity state names. */
const searchOf = (item: Item) =>
	Arr.findFirst(TOOL_STATES, ([name]) => name === item).pipe(
		Option.flatMap(([, answers]) => Option.fromUndefinedOr(answers.search)),
		Option.getOrElse(() => ({})),
	)

export const lab = nativeShellLab("Agent tool", {
	path: "/lab/agent-tool",
	items: ITEMS,
	route: (item) => AppRoute.AgentSessionTool({ toolName: "submit_candidate", search: searchOf(item) }),
	orgId: "org_lab_agent_tools",
	page: (item) =>
		defineNativePage(
			"AgentSessionTool",
			ToolPageNoDeps.pipe(Component.provide(agentIslandLayers(toolAgentAnswers(answersOf(item))))),
			agentToolPageSpec,
		),
})
