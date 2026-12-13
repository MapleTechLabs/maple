// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/mcp-servers`: every service that answers MCP requests. One instance per org; search changes arrive as props. */
import { Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { resolveColor } from "@maple/views/charts/theme-colors"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Number as Num, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { McpServersSearch } from "../../route/search"
import { appRequestsLayer, Navigate } from "../../app-requests"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { GetMcpServers, ResolveMcpWindow } from "../../queries/mcp"
import { ListBody } from "./ListView"
import { OpenMcpConventions, RefreshMcp, reloadSpin, TimeMessages } from "./messages"
import { ChartsReady, matchRead, PageLoading, TimeActions } from "./Parts"
import { DEFAULT_MCP_PRESET, hrefOfView, type Search, windowArgs, windowSearch } from "./shared"
import { NoServersState } from "./States"
import { MCP_CHART_TOKENS } from "./view-data"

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
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshMcp.make({}))
				.run(CompleteMcpServersReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(
				navigate({
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: DEFAULT_MCP_PRESET,
				}),
			),
		PickedTimeRange: ($, { patch }) => $.run(navigate({ ...$.props.search, ...patch })),
		RejectedTimeRange: ($) => $.model,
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
						onEmpty: () => PageLoading(h),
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
								? NoServersState(h, { onInstrument })
								: ChartsReady(h, queries.chartRuntime, queries.themeColors, (theme) =>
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
