// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { resolveWindow } from "../../../data/time-range"
import { defineNativePage, type NativePageSpec } from "../../island"
import { EvalsPage, EvalsProps } from "./evals/EvalsPage"
import { EvaluatorPage, evaluatorArgs, EvaluatorProps } from "./evaluator/EvaluatorPage"
import { scoresWindow } from "./evals-data"
import { toolSelection } from "../../kit/tools/model"
import { ToolsProps } from "./tools/messages"
import { errorTrendBucket } from "../../kit/tools/tool-error-display"
import { ToolProps } from "./tool/messages"
import { selectionOf, ToolPage } from "./tool/ToolPage"
import { rangeOf } from "./tool/ToolView"
import { ToolsPage } from "./tools/ToolsPage"
import { ListPage } from "./list/ListPage"
import { ListProps } from "./list/messages"
import { effectiveSearch } from "./list/derive"
import { AGENT_SESSIONS_CRUMB, DEFAULT_AGENT_PRESET, EVALS_CRUMB, type TimeSearch } from "./Parts"
import { resolveWindow as resolveSessionWindow } from "@maple/agent-sessions"
import { SessionProps } from "./session/messages"
import { SessionPage } from "./session/SessionPage"
import { preloadQuery } from "../../queries/define"
import { ListAiEvaluators } from "../../queries/agent-evals"
import { GetAiEvaluator } from "../../queries/agent-evals"
import { GetAgentSessionFirstPage } from "../../queries/agent-session"
import { ListAiSessions } from "../../queries/agent-sessions-list"
import { GetAiToolCurrentTotals } from "../../queries/agent-tool"
import { GetAiToolErrors } from "../../queries/agent-tool"
import { GetAiToolTotals } from "../../queries/agent-tools"
import { GetAiToolBreakdowns } from "../../queries/agent-tools"

/** The window a link's search resolves to, as the page resolves it on entry. */
const linkWindow = (search: TimeSearch, timeZone: string, nowMs: number) =>
	resolveWindow(
		{
			startTime: search.startTime,
			endTime: search.endTime,
			preset: search.timePreset ?? DEFAULT_AGENT_PRESET,
			snap: true,
			timeZone,
		},
		nowMs,
	)

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const agentEvalsPageSpec: NativePageSpec<"AgentSessionEvals", EvalsProps> = {
	routes: ["AgentSessionEvals"],
	propsSchema: EvalsProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [AGENT_SESSIONS_CRUMB, { label: "Evals" }],
	// A link warms the evaluators.
	preload: (route, envelope, nowMs) => {
		const { orgId, timeZone } = envelope.context
		const window = scoresWindow(linkWindow(route.search, timeZone, nowMs), nowMs, route.search)
		return [preloadQuery(ListAiEvaluators, { orgId, ...window })]
	},
}

/** `/agent-sessions/evals`: one instance per org; search changes arrive as props. */
export const evalsPage = defineNativePage("AgentSessionEvals", EvalsPage, agentEvalsPageSpec)

export const agentEvaluatorPageSpec: NativePageSpec<"AgentSessionEvaluator", EvaluatorProps> = {
	routes: ["AgentSessionEvaluator"],
	propsSchema: EvaluatorProps,
	props: (route, envelope) => ({ name: route.name, search: route.search, ...envelope }),
	breadcrumbs: [AGENT_SESSIONS_CRUMB, EVALS_CRUMB],
	// A link warms the evaluator's read.
	preload: (route, envelope, nowMs) => {
		const { orgId, timeZone } = envelope.context
		const window = linkWindow(route.search, timeZone, nowMs)
		return [preloadQuery(GetAiEvaluator, evaluatorArgs(orgId, route.name, route.search, window, nowMs))]
	},
}

/** `/agent-sessions/evals/$name`: one instance across evaluators; route changes arrive as props. */
export const evaluatorPage = defineNativePage("AgentSessionEvaluator", EvaluatorPage, agentEvaluatorPageSpec)

export const agentToolsPageSpec: NativePageSpec<"AgentSessionTools", ToolsProps> = {
	routes: ["AgentSessionTools"],
	propsSchema: ToolsProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [AGENT_SESSIONS_CRUMB, { label: "Tools" }],
	// A link warms the totals and the table, the reads the page waits on first.
	preload: (route, envelope, nowMs) => {
		const { orgId, timeZone } = envelope.context
		const args = {
			orgId,
			selection: toolSelection(route.search, linkWindow(route.search, timeZone, nowMs)),
		}
		return [preloadQuery(GetAiToolTotals, args), preloadQuery(GetAiToolBreakdowns, args)]
	},
}

/** `/agent-sessions/tools`: one instance per org; search changes arrive as props. */
export const toolsPage = defineNativePage("AgentSessionTools", ToolsPage, agentToolsPageSpec)

export const agentToolPageSpec: NativePageSpec<"AgentSessionTool", ToolProps> = {
	routes: ["AgentSessionTool"],
	propsSchema: ToolProps,
	props: (route, envelope) => ({ toolName: route.toolName, search: route.search, ...envelope }),
	breadcrumbs: [AGENT_SESSIONS_CRUMB, { label: "Tools", href: "/agent-sessions/tools" }],
	// A link warms the header's totals and the Errors table.
	preload: (route, envelope, nowMs) => {
		const { orgId, timeZone } = envelope.context
		const window = linkWindow(route.search, timeZone, nowMs)
		const props = { toolName: route.toolName, search: route.search, ...envelope }
		const selection = selectionOf(props, window)
		const range = rangeOf(window)
		return [
			preloadQuery(GetAiToolCurrentTotals, { orgId, selection }),
			preloadQuery(GetAiToolErrors, {
				orgId,
				selection,
				bucketSeconds: errorTrendBucket(range.startMs, range.endMs).seconds,
			}),
		]
	},
}

/** `/agent-sessions/tools/$tool`: one instance across tools; route changes arrive as props. */
export const toolPage = defineNativePage("AgentSessionTool", ToolPage, agentToolPageSpec)

export const agentSessionsPageSpec: NativePageSpec<"AgentSessions", ListProps> = {
	routes: ["AgentSessions"],
	propsSchema: ListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Agent sessions", isPageHeading: true }],
	// A link warms the first page, the read the page waits on first.
	preload: (route, envelope, nowMs) => {
		const { orgId, timeZone, hasLlmEvals } = envelope.context
		return [
			preloadQuery(ListAiSessions, {
				orgId,
				search: effectiveSearch(route.search, hasLlmEvals === true),
				window: resolveWindow({ preset: "7d", snap: false, timeZone }, nowMs),
			}),
		]
	},
}

/** `/agent-sessions`: one instance per org; search changes arrive as props. */
export const agentSessionsPage = defineNativePage("AgentSessionsList", ListPage, agentSessionsPageSpec)

export const agentSessionPageSpec: NativePageSpec<"AgentSession", SessionProps> = {
	routes: ["AgentSession"],
	// One instance per session, as the Foldkit page kept; a view or span change arrives as props.
	key: (route) => `AgentSession:${route.sessionId}`,
	propsSchema: SessionProps,
	props: (route, envelope) => ({ sessionId: route.sessionId, search: route.search, ...envelope }),
	breadcrumbs: [AGENT_SESSIONS_CRUMB],
	// A link warms the first page of spans, the read every view waits on.
	preload: (route, envelope) => [
		preloadQuery(GetAgentSessionFirstPage, {
			orgId: envelope.context.orgId,
			sessionId: route.sessionId,
			window: resolveSessionWindow(route.search.t, route.search.end) ?? null,
		}),
	],
}

/** `/agent-sessions/$sessionId`: one session's Overview, Traces, Flow and Transcript. */
export const sessionPage = defineNativePage("AgentSession", SessionPage, agentSessionPageSpec)
