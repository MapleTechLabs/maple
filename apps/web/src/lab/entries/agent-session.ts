// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../island"
import { agentSessionPageSpec } from "../../pages/agent-sessions"
import { sessionIslandLayers } from "../../pages/agent-sessions/session/fixture-answers"
import { SessionPageNoDeps } from "../../pages/agent-sessions/session/SessionPage"
import { SESSION_ID, SESSION_STATES, type SessionAnswers } from "../../pages/agent-sessions/session/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/agent-session?item=<state>`: the session page (Effect UI) inside the real shell, on the
// package's fixtures: every view, the open span popover, the clean and capture-off sessions, and
// the loading, failed, too-large and not-found frames. No warehouse reads.

const ITEMS = [
	"overview",
	"overview-clean",
	"overview-capture-off",
	"trace",
	"trace-span",
	"flow",
	"transcript",
	"transcript-tool",
	"transcript-events",
	"transcript-events-unread",
	"loading",
	"failed",
	"too-large",
	"not-found",
	"not-found-windowed",
] as const
type Item = (typeof ITEMS)[number]

const answersOf = (item: Item): SessionAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(SESSION_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): SessionAnswers => ({}),
	)

export const lab = nativeShellLab("Agent session", {
	path: "/lab/agent-session",
	items: ITEMS,
	route: (item) => AppRoute.AgentSession({ sessionId: SESSION_ID, search: answersOf(item).search ?? {} }),
	orgId: "org_lab_agent_session",
	page: (item) =>
		defineNativePage(
			"AgentSession",
			SessionPageNoDeps.pipe(Component.provide(sessionIslandLayers(answersOf(item)))),
			agentSessionPageSpec,
		),
})
