// Baselines: the Foldkit MCP hub's HTML per route and state, written while it still renders.
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/mcp/hub/message"
import type { Model } from "../../../page/mcp/hub/model"
import { init, type McpRoute, update } from "../../../page/mcp/hub/update"
import { view } from "../../../page/mcp/hub/view"
import { AppRoute } from "../../../route"
import {
	MCP_NOW,
	MCP_WINDOW,
	NO_SESSIONS,
	OVERVIEW,
	QUIET_OVERVIEW,
	QUIET_SESSIONS,
	SERVERS,
	SESSION,
	SESSIONS,
	TOOL,
	USER_SESSION,
} from "./fixture-data"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const CONTEXT: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const FAILURE = toLoadFailure(new Error("The warehouse is unreachable"))

const step = (model: Model, message: Message) => update(model, message, CONTEXT).model

const html = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "page",
			model,
			view,
			viewInputs: { context: CONTEXT },
			toParentMessage: (m) => m,
		}),
	)

/** The route with its window resolved: the URL's own range, else the fixture day. */
const windowed = (route: McpRoute): Model => {
	const { search } = route
	const window =
		search.startTime !== undefined && search.endTime !== undefined
			? { startTime: search.startTime, endTime: search.endTime }
			: MCP_WINDOW
	return step(
		init(route, CONTEXT).model,
		Message.CompletedResolveWindow({ window, nowMs: MCP_NOW, mode: "Load" }),
	)
}

const CHARTS_READY = [Message.CompletedLoadChartRuntime(), Message.ResolvedThemeColors({ colors: {} })]

type Reply = (model: Model) => Message
type Read<A> = Result.Result<A, typeof FAILURE>

/** The view's one read answered, with the chart runtime and theme in. */
const answered = (route: McpRoute, reply: Reply, extra: ReadonlyArray<Message> = CHARTS_READY): Model => {
	const model = windowed(route)
	return Arr.reduce([reply(model), ...extra], model, step)
}

const serversRead =
	(result: Read<{ readonly servers: typeof SERVERS }>): Reply =>
	(model) =>
		Message.CompletedFetchServers({ key: model.servers.key ?? "", result })
const overviewRead =
	(result: Read<typeof OVERVIEW>): Reply =>
	(model) =>
		Message.CompletedFetchOverview({ key: model.overview.key ?? "", result })
const toolRead =
	(result: Read<typeof TOOL>): Reply =>
	(model) =>
		Message.CompletedFetchTool({ key: model.tool.key ?? "", result })
const sessionsRead =
	(result: Read<typeof SESSIONS>): Reply =>
	(model) =>
		Message.CompletedFetchSessions({ key: model.sessions.key ?? "", result })
const sessionRead =
	(result: Read<typeof SESSION>): Reply =>
	(model) =>
		Message.CompletedFetchSession({ key: model.session.key ?? "", result })

const ok = Result.succeed
const failed = Result.fail(FAILURE)

const servers = (search: Parameters<typeof AppRoute.McpServers>[0]["search"] = {}) =>
	AppRoute.McpServers({ search })
const server = (search: Parameters<typeof AppRoute.McpServer>[0]["search"] = {}) =>
	AppRoute.McpServer({ serviceName: "maple-ai", search })
const tool = (search: Parameters<typeof AppRoute.McpServerTool>[0]["search"] = {}) =>
	AppRoute.McpServerTool({ serviceName: "maple-ai", toolName: "run_sql", search })
const sessions = (search: Parameters<typeof AppRoute.McpServerSessions>[0]["search"] = {}) =>
	AppRoute.McpServerSessions({ serviceName: "maple-ai", search })
const session = (sessionId: string) =>
	AppRoute.McpServerSession({ serviceName: "maple-ai", sessionId, search: {} })

const CUSTOM = { startTime: "2026-10-30 00:00:00", endTime: "2026-11-01 00:00:00" }

/** Each state, keyed by `<route>-<state>`. */
export const BASELINE_STATES: ReadonlyArray<readonly [string, () => Model]> = [
	["servers-resolving", () => init(servers(), CONTEXT).model],
	["servers-loading", () => windowed(servers())],
	["servers-failed", () => answered(servers(), serversRead(failed))],
	["servers-empty", () => answered(servers(), serversRead(ok({ servers: [] })))],
	["servers-charts-loading", () => answered(servers(), serversRead(ok({ servers: SERVERS })), [])],
	[
		"servers-charts-failed",
		() =>
			answered(servers(), serversRead(ok({ servers: SERVERS })), [
				Message.FailedLoadChartRuntime({ reason: "chunk 404" }),
			]),
	],
	["servers-loaded", () => answered(servers(), serversRead(ok({ servers: SERVERS })))],
	["servers-custom-range", () => answered(servers(CUSTOM), serversRead(ok({ servers: SERVERS })))],
	[
		"servers-preset-week",
		() => answered(servers({ timePreset: "1w" }), serversRead(ok({ servers: SERVERS }))),
	],
	["server-loading", () => windowed(server())],
	["server-failed", () => answered(server(), overviewRead(failed))],
	["server-quiet", () => answered(server(), overviewRead(ok(QUIET_OVERVIEW)))],
	["server-loaded", () => answered(server(), overviewRead(ok(OVERVIEW)))],
	["server-error-rate", () => answered(server({ metric: "error_rate" }), overviewRead(ok(OVERVIEW)))],
	[
		"server-duration-p50",
		() => answered(server({ metric: "duration", percentile: "p50" }), overviewRead(ok(OVERVIEW))),
	],
	["server-clients", () => answered(server({ metric: "clients" }), overviewRead(ok(OVERVIEW)))],
	["server-client-info", () => answered(server({ identity: "info" }), overviewRead(ok(OVERVIEW)))],
	[
		"server-filtered",
		() =>
			answered(
				server({ client: "curl", kind: "script", failing: true, q: "sql" }),
				overviewRead(ok({ ...OVERVIEW, tools: [] })),
			),
	],
	["tool-loading", () => windowed(tool())],
	["tool-failed", () => answered(tool(), toolRead(failed))],
	["tool-loaded", () => answered(tool(), toolRead(ok(TOOL)))],
	["tool-failed-calls", () => answered(tool({ calls: "failed", percentile: "p95" }), toolRead(ok(TOOL)))],
	["sessions-loading", () => windowed(sessions())],
	["sessions-failed", () => answered(sessions(), sessionsRead(failed))],
	["sessions-quiet", () => answered(sessions(), sessionsRead(ok(QUIET_SESSIONS)))],
	["sessions-none", () => answered(sessions(), sessionsRead(ok(NO_SESSIONS)))],
	["sessions-loaded", () => answered(sessions(), sessionsRead(ok(SESSIONS)))],
	["sessions-filtered", () => answered(sessions({ failing: true, q: "u_42" }), sessionsRead(ok(SESSIONS)))],
	["session-loading", () => windowed(session("7f3c2a9e"))],
	["session-user-loading", () => windowed(session("user:u_42:1761995520000"))],
	["session-failed", () => answered(session("7f3c2a9e"), sessionRead(failed))],
	["session-not-found", () => answered(session("7f3c2a9e"), sessionRead(ok({ ...SESSION, requests: [] })))],
	["session-loaded", () => answered(session("7f3c2a9e"), sessionRead(ok(SESSION)))],
	["session-user", () => answered(session("user:u_42:1761995520000"), sessionRead(ok(USER_SESSION)))],
]

describe("MCP hub baselines", () => {
	it.each(BASELINE_STATES)("%s", async (state, model) => {
		await expect(await html(model())).toMatchFileSnapshot(`./__parity__/${state}.html`)
	})
})
