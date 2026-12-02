// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { defineNativePage } from "../../native/island"
import { agentSessionsPageSpec } from "../../native/pages/agent-sessions"
import { agentIslandLayers } from "../../native/pages/agent-sessions/fixtures"
import { listAgentAnswers } from "../../native/pages/agent-sessions/list/fixture-answers"
import { ListPageNoDeps } from "../../native/pages/agent-sessions/list/ListPage"
import { type ListAnswers, NO_TRACES, TRACES_ABSENT } from "../../native/pages/agent-sessions/list/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/agent-sessions?item=<state>`: the sessions list (Effect UI) inside the real shell, over rows
// chosen to break its lanes: a nameless session, an unidentified vendor, ms next to hours, no usage at
// all, both kinds of failure. Its rail, switch, sort and search write the URL.

const ITEMS = ["loaded", "has-more", "empty", "no-traces", "failed", "loading"] as const
type Item = (typeof ITEMS)[number]

const answersOf = (item: Item): ListAnswers => {
	switch (item) {
		case "loaded":
			return { reads: "fixture", presence: NO_TRACES }
		case "has-more":
			return { reads: "full", presence: NO_TRACES }
		case "empty":
			return { reads: "empty", presence: NO_TRACES }
		case "no-traces":
			return { reads: "empty", presence: TRACES_ABSENT }
		case "failed":
			return { reads: "failed", presence: NO_TRACES }
		case "loading":
			return {}
	}
}

export const lab = nativeShellLab("Agent sessions list", {
	path: "/lab/agent-sessions",
	items: ITEMS,
	route: AppRoute.AgentSessions({ search: {} }),
	orgId: "org_lab_agent_sessions",
	page: (item) =>
		defineNativePage(
			"AgentSessionsList",
			ListPageNoDeps.pipe(Component.provide(agentIslandLayers(listAgentAnswers(answersOf(item))))),
			agentSessionsPageSpec,
		),
})
