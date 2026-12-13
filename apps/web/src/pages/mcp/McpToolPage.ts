// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/mcp-servers/$service/tools/$tool`: one MCP tool. One instance across tools; route changes arrive as props. */
import { Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { focusToggleGroupItem } from "@maple/views/kit/ToggleGroup"
import { Number as Num, Option, Record, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../route"
import { McpServersSearch } from "../../route/search"
import { appRequestsLayer, Navigate } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { DetailTitle } from "../../kit/DetailHeader"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { GetMcpTool, ResolveMcpWindow, type ToolArgs } from "../../queries/mcp"
import { toolOf } from "./data"
import type { McpChartEnv } from "./McpKit"
import { RefreshMcp, reloadSpin, TimeMessages } from "./messages"
import {
	ChartsReady,
	FilterToolbar,
	isRefreshing,
	kindOf,
	matchRead,
	resultFor,
	type Segment,
	Segmented,
	TimeActions,
} from "./Parts"
import {
	DEFAULT_MCP_PRESET,
	hrefOfView,
	type Search,
	SERVERS_CRUMB,
	serverCrumb,
	tracesHref,
	windowArgs,
	windowWordsOf,
} from "./shared"
import { ServerError, ServerLoading } from "./States"
import { ToolBody } from "./ToolView"
import { MCP_CHART_TOKENS, scopeText } from "./view-data"

export const McpToolProps = nativePageProps({
	service: Schema.String,
	tool: Schema.String,
	search: McpServersSearch,
})
export type McpToolProps = typeof McpToolProps.Type

export const McpToolMessage = UiSchema.TaggedEnum({
	...TimeMessages,
	ToggledFailingOnly: {},
	PickedClient: { value: Schema.UndefinedOr(Schema.String) },
	PickedKind: { value: Schema.UndefinedOr(Schema.String) },
	ClickedCalls: { value: Schema.String, index: Schema.Number },
	ArrowedCalls: { index: Schema.Number },
	CompletedFocusToggle: {},
	ClickedOpenErrorGroup: { errorType: Schema.String },
	ClickedOpenTrace: { traceId: Schema.String },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
})
export type McpToolMessage = typeof McpToolMessage.Type

export const CompleteMcpToolReloadSpin = reloadSpin("mcp/tool/CompleteReloadSpin", (version) =>
	McpToolMessage.CompletedReloadSpin({ version }),
)

const Model = Schema.Struct({
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	charts: Schema.Record(Schema.String, Chart.Model),
	callsHighlight: Schema.Number,
})

const CALL_ITEMS = [
	{ value: "slowest", label: "slowest" },
	{ value: "failed", label: "failed" },
	{ value: "recent", label: "recent" },
]

/** The tool read's inputs, in the Foldkit hub's key order. */
export const toolArgs = (
	orgId: string,
	service: string,
	tool: string,
	search: Search,
	window: Parameters<typeof windowArgs>[0],
): ToolArgs => ({
	orgId,
	...windowArgs(window),
	client: search.client,
	kind: search.kind,
	service,
	tool,
	failingOnly: search.failing === true,
})

const McpToolDef = Html.component({
	name: "McpToolPage",
	props: McpToolProps,
	model: Model,
	message: McpToolMessage,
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
		tool: {
			query: GetMcpTool,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? toolArgs(
							props.context.orgId,
							props.service,
							props.tool,
							props.search,
							queries.window.value.window,
						)
					: undefined,
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: MCP_CHART_TOKENS }) },
	},
})

const navigateTo = (props: McpToolProps, search: Search) =>
	Navigate.make({
		url: hrefOfView({ _tag: "Tool", service: props.service, tool: props.tool }, search),
		isReplace: false,
	})

export const McpToolPageNoDeps = McpToolDef.make({
	init: ($) => $.set({ refreshVersion: 0, isReloading: false, charts: {}, callsHighlight: 0 }),
	update: {
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshMcp.make({}))
				.run(CompleteMcpToolReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo($.props, {
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: DEFAULT_MCP_PRESET,
				}),
			),
		PickedTimeRange: ($, { patch }) => $.run(navigateTo($.props, { ...$.props.search, ...patch })),
		RejectedTimeRange: ($) => $.model,
		ToggledFailingOnly: ($) =>
			$.run(
				navigateTo($.props, {
					...$.props.search,
					failing: $.props.search.failing === true ? undefined : true,
				}),
			),
		PickedClient: ($, { value }) => $.run(navigateTo($.props, { ...$.props.search, client: value })),
		PickedKind: ($, { value }) => $.run(navigateTo($.props, { ...$.props.search, kind: kindOf(value) })),
		// A press on the pressed list leaves the URL as it was.
		ClickedCalls: ($, { value, index }) => {
			const next = $.evolve({ callsHighlight: index })
			return (value !== "slowest" && value !== "failed" && value !== "recent") ||
				value === ($.props.search.calls ?? "slowest")
				? next
				: next.run(
						navigateTo($.props, {
							...$.props.search,
							calls: value === "slowest" ? undefined : value,
						}),
					)
		},
		ArrowedCalls: ($, { index }) =>
			$.evolve({ callsHighlight: index }).run(
				focusToggleGroupItem("Calls", index, McpToolMessage.CompletedFocusToggle()),
			),
		CompletedFocusToggle: ($) => $.model,
		ClickedOpenErrorGroup: ($, { errorType }) =>
			$.run(
				Navigate.make({
					url: tracesHref({
						service: $.props.service,
						tool: $.props.tool,
						errorType,
						search: $.props.search,
					}),
					isReplace: false,
				}),
			),
		ClickedOpenTrace: ($, { traceId }) =>
			$.run(Navigate.make({ url: hrefOf(AppRoute.Trace({ traceId, search: {} })), isReplace: false })),
		GotChartMessage: ($, { chartId, message }) =>
			$.evolve({
				charts: Record.set(
					$.model.charts,
					chartId,
					Chart.update(
						Option.getOrElse(Record.get($.model.charts, chartId), () => Chart.init()),
						message,
					),
				),
			}),
		Ignored: ($) => $.model,
	},
	subscriptions: ($) => [
		reportBreadcrumbs([SERVERS_CRUMB, serverCrumb($.props.service), { label: $.props.tool }]),
	],
	view: (h, model) => {
		const { search, context, service, tool } = h.props
		const { queries } = h
		const timeZone = context.timeZone
		const resolved = AsyncResult.isSuccess(queries.window) ? queries.window.value : null
		const nowMs = resolved?.nowMs ?? 0
		const window = windowWordsOf(search, resolved?.window ?? null)
		const detail = resultFor(queries.tool, (value) => value.service === service && value.tool === tool)
		const data = AsyncResult.isSuccess(detail) ? detail.value : undefined
		const description: ReadonlyArray<Segment<McpToolMessage>> =
			data === undefined || data.calls === 0
				? ["MCP tool"]
				: [
						`${data.calls.toLocaleString()} calls from ${data.clients} ${data.clients === 1 ? "client" : "clients"} · `,
						Timestamp(h, {
							value: data.lastCallMs,
							format: "relative",
							nowMs,
							timeZone,
							prefix: "last call",
						}),
					]
		const chartEnv = (theme: ThemeColors): McpChartEnv<McpToolMessage> => ({
			charts: model.charts,
			theme,
			timeZone,
			onChart: (chartId, message) => McpToolMessage.GotChartMessage({ chartId, message }),
			spark: { color: resolveColor(theme, "--primary"), onMessage: () => McpToolMessage.Ignored() },
		})
		const body = matchRead<NonNullable<typeof data>, View.Content<McpToolMessage>>(detail, {
			onEmpty: () => ServerLoading(h),
			onFailure: (failure) => ServerError(h, { failure, onRetry: McpToolMessage.ClickedReload() }),
			onData: (response) =>
				window === undefined
					? ServerLoading(h)
					: ChartsReady(h, queries.chartRuntime, queries.themeColors, (theme) =>
							ToolBody(h, toolOf(response), {
								env: chartEnv(theme),
								toolbar: FilterToolbar(h, {
									search,
									clients: response.allClients,
									isWaiting: isRefreshing(detail),
									onPickClient: (value) => McpToolMessage.PickedClient({ value }),
									onPickKind: (value) => McpToolMessage.PickedKind({ value }),
									onToggleFailingOnly: McpToolMessage.ToggledFailingOnly(),
								}),
								scope: scopeText(tool, {
									search: "",
									client: search.client,
									kind: search.kind,
									isFailingOnly: search.failing === true,
								}),
								window,
								percentile: search.percentile ?? "p90",
								callList: search.calls ?? "slowest",
								callsToggle: Segmented(h, {
									label: "Calls",
									value: search.calls ?? "slowest",
									highlightedIndex: model.callsHighlight,
									items: CALL_ITEMS,
									onClick: (value, index) => McpToolMessage.ClickedCalls({ value, index }),
									onArrow: (index) => McpToolMessage.ArrowedCalls({ index }),
								}),
								onOpenGroup: (errorType) =>
									McpToolMessage.ClickedOpenErrorGroup({ errorType }),
								onOpenTrace: (traceId) => McpToolMessage.ClickedOpenTrace({ traceId }),
								tracesHref: (target) => tracesHref({ service, tool, search, ...target }),
								nowMs,
							}),
						),
		})
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					titleContent: DetailTitle(h, {
						kind: ["MCP tool"],
						title: [tool],
						mono: true,
						description,
					}),
					actions: TimeActions(h, {
						search,
						window: resolved?.window ?? null,
						isReloading: model.isReloading,
						onReset: McpToolMessage.ClickedResetTimeRange(),
						onReload: McpToolMessage.ClickedReload(),
						onPicked: (patch) => McpToolMessage.PickedTimeRange({ patch }),
						onRejected: McpToolMessage.RejectedTimeRange(),
					}),
					scrollClassName: "p-0",
				},
				[body],
			),
		)
	},
})

export const mcpToolLayers = [
	ResolveMcpWindow.layer,
	GetMcpTool.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshMcp.layer,
	...appRequestsLayer,
] as const

export const McpToolPage = McpToolPageNoDeps.pipe(Component.provide(mcpToolLayers))
