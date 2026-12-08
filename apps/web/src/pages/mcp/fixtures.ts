// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The MCP hub on fixture data, for its tests and lab entries: no API, no writes. */
import { ChartRuntimeLoadError } from "@maple/views/charts/chart-runtime"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	GetMcpOverview,
	GetMcpServers,
	GetMcpSession,
	GetMcpSessions,
	GetMcpTool,
	type OverviewArgs,
	type OverviewData,
	ResolveMcpWindow,
	type ServersArgs,
	type ServersData,
	type SessionArgs,
	type SessionData,
	type SessionsArgs,
	type SessionsData,
	type ToolArgs,
	type ToolData,
} from "../../queries/mcp"
import { MCP_NOW, MCP_WINDOW } from "./fixture-data"
import { OpenMcpConventions, RefreshMcp } from "./messages"

/** One read's answer for its args; `Effect.never` is a read still out. */
type Answer<Args, A> = (args: Args) => Effect.Effect<A, LoadFailure>

export type McpAnswers = Readonly<{
	servers?: Answer<ServersArgs, ServersData> | undefined
	overview?: Answer<OverviewArgs, OverviewData> | undefined
	tool?: Answer<ToolArgs, ToolData> | undefined
	sessions?: Answer<SessionsArgs, SessionsData> | undefined
	session?: Answer<SessionArgs, SessionData> | undefined
	/** The chart chunk: loaded (default), still out, or failed. */
	charts?: "loaded" | "pending" | "failed" | undefined
}>

const pending = () => Effect.never

/** The chart chunk's failure, as the Foldkit hub got it. */
export const CHARTS_FAILURE = toLoadFailure(
	new ChartRuntimeLoadError({ message: "chunk 404", cause: "chunk 404" }),
)

/** The URL's own range when it names one, the fixture day otherwise. */
const fixtureWindow = ResolveMcpWindow.toLayer(({ startTime, endTime }) =>
	Effect.succeed({
		window: startTime !== undefined && endTime !== undefined ? { startTime, endTime } : MCP_WINDOW,
		nowMs: MCP_NOW,
	}),
)

const hubData = (answers: McpAnswers) =>
	Layer.mergeAll(
		fixtureWindow,
		GetMcpServers.toLayer(answers.servers ?? pending),
		GetMcpOverview.toLayer(answers.overview ?? pending),
		GetMcpTool.toLayer(answers.tool ?? pending),
		GetMcpSessions.toLayer(answers.sessions ?? pending),
		GetMcpSession.toLayer(answers.session ?? pending),
		LoadChartRuntime.toLayer(() =>
			answers.charts === "pending"
				? Effect.never
				: answers.charts === "failed"
					? Effect.fail(CHARTS_FAILURE)
					: Effect.succeed({}),
		),
		ReadThemeColors.toLayer(() => Stream.make({})),
		RefreshMcp.toLayer(() => Effect.void),
	)

/** Every app request dropped: no root to answer them. */
const silentRequests = Layer.mergeAll(
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
	PinNamespace.toLayer(() => Effect.void),
	OpenMcpConventions.toLayer(() => Effect.void),
	Outbox.silent,
)

/** Every service an MCP page needs, app requests dropped. */
export const mcpFixtureLayer = (answers: McpAnswers) => Layer.mergeAll(hubData(answers), silentRequests)

/** The hub's reads with the real app requests, for the shell lab's island. */
export const mcpIslandLayers = (answers: McpAnswers) =>
	[hubData(answers), OpenMcpConventions.layer, ...appRequestsLayer] as const

/** An MCP page's props in `orgId` at UTC, on a desktop viewport. */
export const mcpFixtureContext = (orgId: string) => ({
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
