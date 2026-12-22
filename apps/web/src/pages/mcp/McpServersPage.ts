/** `/mcp-servers`: every service that answers MCP requests. One instance per org; search changes arrive as props. */
import { Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { resolveColor } from "@maple/views/charts/theme-colors"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { McpServersSearch } from "../../route/search"
import { appRequestsLayer, Navigate } from "../../app-requests"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import type { TimeWindow } from "../../data/time-range"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { GetMcpServers, ResolveMcpWindow } from "../../queries/mcp"
import { ListBody, ServersLoading } from "./ListView"
import { OpenMcpConventions, RefreshMcp, reloadSpin, TimeMessages } from "./messages"
import { ChartsReady, matchRead, TimeActions } from "./Parts"
import {
	DEFAULT_MCP_PRESET,
	hrefOfView,
	type Search,
	widenedSearch,
	widenLabel,
	windowArgs,
	windowPhrase,
	windowSearch,
	windowWordsOf,
} from "./shared"
import { NoServersState, type Widen } from "./States"
import { MCP_CHART_TOKENS } from "./view-data"
import { quietFrameHandlers } from "../../kit/time-frame"

export const McpServersProps = nativePageProps({ search: McpServersSearch })
export type McpServersProps = typeof McpServersProps.Type

export const McpServersMessage = UiSchema.TaggedEnum({
	...TimeMessages,
	ClickedOpenServer: { service: Schema.String },
	ClickedInstrument: {},
})
export type McpServersMessage = typeof McpServersMessage.Type

export const CompleteMcpServersReloadSpin = reloadSpin("mcp/servers/CompleteReloadSpin", (version) =>
	McpServersMessage.CompletedReloadSpin({ version }),
)

const Model = Schema.Struct({
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})

const DESCRIPTION =
	"Every service that answers MCP requests: the tools agents call, the clients calling them, and why calls fail."

/** A longer window to look in, picked like one from the range menu. */
const widenOf = (window: TimeWindow | null, search: Search): Widen<McpServersMessage> | undefined => {
	const label = widenLabel(window, search)
	const wider = widenedSearch(window, search)
	return label === undefined || wider === undefined
		? undefined
		: {
				label,
				onWiden: McpServersMessage.PickedTimeRange({
					patch: { startTime: undefined, endTime: undefined, timePreset: wider.timePreset },
				}),
			}
}

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOfView({ _tag: "Servers" }, search), isReplace: false })

const McpServersDef = Html.component({
	name: "McpServersPage",
	props: McpServersProps,
	model: Model,
	message: McpServersMessage,
	queries: {
		window: {
			query: ResolveMcpWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_MCP_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		servers: {
			query: GetMcpServers,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...windowArgs(queries.window.value.window) }
					: undefined,
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: MCP_CHART_TOKENS }) },
	},
})

export const McpServersPageNoDeps = McpServersDef.make({
	init: ($) => $.set({ refreshVersion: 0, isReloading: false }),
	update: {
		// The window re-reads up to now; a window that cannot move (a custom range) refetches its read.
		...quietFrameHandlers({
			message: McpServersMessage,
			defaultPreset: DEFAULT_MCP_PRESET,
			navigate: navigate,
			reload: () => [RefreshMcp.make({})],
			completeSpin: (version) => CompleteMcpServersReloadSpin.make({ version }),
		}),
		ClickedOpenServer: ($, { service }) =>
			$.run(
				Navigate.make({
					url: hrefOfView({ _tag: "Server", service }, windowSearch($.props.search)),
					isReplace: false,
				}),
			),
		ClickedInstrument: ($) => $.run(OpenMcpConventions.make({})),
		Ignored: ($) => $.model,
	},
	view: (h, model) => {
		const { search, context } = h.props
		const { queries } = h
		const window = AsyncResult.isSuccess(queries.window) ? queries.window.value : null
		const words = windowWordsOf(search, window?.window ?? null)
		const onInstrument = McpServersMessage.ClickedInstrument()
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					title: "MCP servers",
					description: DESCRIPTION,
					actions: TimeActions(h, {
						search,
						window: window?.window ?? null,
						timeZone: h.props.context.timeZone,
						isReloading: model.isReloading,
						onReset: McpServersMessage.ClickedResetTimeRange(),
						onReload: McpServersMessage.ClickedReload(),
						onPicked: (patch) => McpServersMessage.PickedTimeRange({ patch }),
						onRejected: McpServersMessage.RejectedTimeRange(),
					}),
					scrollClassName: "p-0",
				},
				[
					matchRead<
						typeof queries.servers extends AsyncResult.AsyncResult<infer A, infer _E> ? A : never,
						View.Content<McpServersMessage>
					>(queries.servers, {
						onEmpty: () => ServersLoading(h),
						onFailure: (failure) =>
							h.div.class("p-4").children(
								ErrorState(h, {
									failure,
									title: "Couldn't load MCP servers",
									onRetry: McpServersMessage.ClickedReload(),
								}),
							),
						onData: (data) =>
							data.servers.length === 0
								? NoServersState(h, {
										onInstrument,
										window: words === undefined ? "selected range" : windowPhrase(words),
										widen: widenOf(window?.window ?? null, search),
									})
								: ChartsReady(
										h,
										queries.chartRuntime,
										queries.themeColors,
										(theme) =>
											ListBody(h, data.servers, {
												onOpenServer: (service) =>
													McpServersMessage.ClickedOpenServer({ service }),
												onInstrument,
												nowMs: window?.nowMs ?? 0,
												timeZone: context.timeZone,
												spark: {
													color: resolveColor(theme, "--primary"),
													onMessage: () => McpServersMessage.Ignored(),
												},
											}),
										ServersLoading(h),
									),
					}),
				],
			),
		)
	},
})

export const mcpServersLayers = [
	ResolveMcpWindow.layer,
	GetMcpServers.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshMcp.layer,
	OpenMcpConventions.layer,
	...appRequestsLayer,
] as const

export const McpServersPage = McpServersPageNoDeps.pipe(Component.provide(mcpServersLayers))
