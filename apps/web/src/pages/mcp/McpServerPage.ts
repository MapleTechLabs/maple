// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/mcp-servers/$service`: one server's tools page. One instance across servers; route changes arrive as props. */
import { Component, Subscription, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { focusToggleGroupItem } from "@maple/views/kit/ToggleGroup"
import { Number as Num, Array as Arr, Option, Record, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ToolPercentile } from "../../kit/tools/model"
import { McpServersSearch } from "../../route/search"
import { appRequestsLayer, Navigate } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { GetMcpOverview, type OverviewArgs, ResolveMcpWindow } from "../../queries/mcp"
import { overviewOf } from "./data"
import { McpChartEnv } from "./McpKit"
import { debounceSearch, RefreshMcp, reloadSpin, TimeMessages } from "./messages"
import {
	ChartsReady,
	ClockStamp,
	FilterToolbar,
	isRefreshing,
	joinParts,
	kindOf,
	matchRead,
	resultFor,
	Segmented,
	type Segment,
	ServerTabs,
	ServerTitle,
	TimeActions,
} from "./Parts"
import { McpMetric, ServerBody } from "./ServerView"
import {
	blankToUndefined,
	DEFAULT_MCP_PRESET,
	hrefOfView,
	type Search,
	SERVERS_CRUMB,
	tracesHref,
	widenedSearch,
	widenLabel,
	windowArgs,
	windowPhrase,
	windowWordsOf,
} from "./shared"
import { QuietWindow, ServerError, ServerLoading } from "./States"
import { MCP_CHART_TOKENS, scopeText } from "./view-data"

export const McpServerProps = nativePageProps({ service: Schema.String, search: McpServersSearch })
export type McpServerProps = typeof McpServerProps.Type

export const McpServerMessage = UiSchema.TaggedEnum({
	...TimeMessages,
	ClickedWiden: {},
	ClickedOpenTool: { tool: Schema.String },
	ClickedOpenTraces: { href: Schema.String },
	ClickedMetric: { metric: McpMetric },
	ChangedSearchInput: { value: Schema.String },
	CompletedSearchDebounce: { version: Schema.Number },
	ToggledFailingOnly: {},
	PickedClient: { value: Schema.UndefinedOr(Schema.String) },
	PickedKind: { value: Schema.UndefinedOr(Schema.String) },
	ClickedPercentile: { value: Schema.String, index: Schema.Number },
	ArrowedPercentile: { index: Schema.Number },
	ClickedIdentity: { value: Schema.String, index: Schema.Number },
	ArrowedIdentity: { index: Schema.Number },
	CompletedFocusToggle: {},
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	/** The URL's server and search box now: a new one resets what is typed. */
	ReadRoute: { key: Schema.String, q: Schema.String },
})
export type McpServerMessage = typeof McpServerMessage.Type

export const CompleteMcpServerReloadSpin = reloadSpin("mcp/server/CompleteReloadSpin", (version) =>
	McpServerMessage.CompletedReloadSpin({ version }),
)
export const DebounceMcpServerSearch = debounceSearch("mcp/server/DebounceSearch", (version) =>
	McpServerMessage.CompletedSearchDebounce({ version }),
)

const Model = Schema.Struct({
	/** The tool search: what is typed, and the debounce run that may still commit it. */
	searchInput: Schema.String,
	searchVersion: Schema.Number,
	/** The server and search box the URL last named. */
	routeKey: Schema.String,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** Each chart's crosshair and tooltip, by chart id. */
	charts: Schema.Record(Schema.String, Chart.Model),
	percentileHighlight: Schema.Number,
	identityHighlight: Schema.Number,
})

const routeKeyOf = (props: McpServerProps) => `${props.service}\u0000${props.search.q ?? ""}`

const PERCENTILE_ITEMS = Arr.map(ToolPercentile.literals, (value) => ({ value, label: value }))
const IDENTITY_ITEMS = [
	{ value: "ua", label: "user agent" },
	{ value: "info", label: "clientInfo" },
]

/** The overview read's inputs, in the Foldkit hub's key order. */
export const overviewArgs = (
	orgId: string,
	service: string,
	search: Search,
	window: Parameters<typeof windowArgs>[0],
): OverviewArgs => ({
	orgId,
	...windowArgs(window),
	client: search.client,
	kind: search.kind,
	service,
	search: blankToUndefined(search.q),
	failingOnly: search.failing === true,
})

const McpServerDef = Html.component({
	name: "McpServerPage",
	props: McpServerProps,
	model: Model,
	message: McpServerMessage,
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
		overview: {
			query: GetMcpOverview,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? overviewArgs(
							props.context.orgId,
							props.service,
							props.search,
							queries.window.value.window,
						)
					: undefined,
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: MCP_CHART_TOKENS }) },
	},
})

type H = Html.H<McpServerMessage>

const navigateTo = (service: string, search: Search) =>
	Navigate.make({ url: hrefOfView({ _tag: "Server", service }, search), isReplace: false })

const hasFilter = (search: Search, searchInput: string) =>
	search.client !== undefined ||
	search.kind !== undefined ||
	search.failing === true ||
	Str.trim(searchInput) !== ""

export const McpServerPageNoDeps = McpServerDef.make({
	init: ($) =>
		$.set({
			searchInput: $.props.search.q ?? "",
			searchVersion: 0,
			routeKey: routeKeyOf($.props),
			refreshVersion: 0,
			isReloading: false,
			charts: {},
			percentileHighlight: 0,
			identityHighlight: 0,
		}),
	update: {
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshMcp.make({}))
				.run(CompleteMcpServerReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo($.props.service, {
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: DEFAULT_MCP_PRESET,
				}),
			),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigateTo($.props.service, { ...$.props.search, ...patch })),
		RejectedTimeRange: ($) => $.model,
		ClickedWiden: ($) => {
			const window = AsyncResult.isSuccess($.queries.window) ? $.queries.window.value.window : null
			const search = widenedSearch(window, $.props.search)
			return search === undefined ? $.model : $.run(navigateTo($.props.service, search))
		},
		ClickedOpenTool: ($, { tool }) =>
			$.run(
				Navigate.make({
					url: hrefOfView(
						{ _tag: "Tool", service: $.props.service, tool },
						{ ...$.props.search, q: undefined, metric: undefined, identity: undefined },
					),
					isReplace: false,
				}),
			),
		ClickedOpenTraces: ($, { href }) => $.run(Navigate.make({ url: href, isReplace: false })),
		ClickedMetric: ($, { metric }) =>
			$.run(
				navigateTo($.props.service, {
					...$.props.search,
					metric: metric === "calls" ? undefined : metric,
				}),
			),
		ChangedSearchInput: ($, { value }) => {
			const searchVersion = Num.increment($.model.searchVersion)
			return $.evolve({ searchInput: value, searchVersion }).run(
				DebounceMcpServerSearch.make({ version: searchVersion }),
			)
		},
		CompletedSearchDebounce: ($, { version }) =>
			version !== $.model.searchVersion
				? $.model
				: $.run(
						navigateTo($.props.service, {
							...$.props.search,
							q: blankToUndefined($.model.searchInput),
						}),
					),
		ToggledFailingOnly: ($) =>
			$.run(
				navigateTo($.props.service, {
					...$.props.search,
					failing: $.props.search.failing === true ? undefined : true,
				}),
			),
		PickedClient: ($, { value }) =>
			$.run(navigateTo($.props.service, { ...$.props.search, client: value })),
		PickedKind: ($, { value }) =>
			$.run(navigateTo($.props.service, { ...$.props.search, kind: kindOf(value) })),
		// A press on the pressed item leaves the URL as it was.
		ClickedPercentile: ($, { value, index }) => {
			const picked = Arr.findFirst(ToolPercentile.literals, (candidate) => candidate === value)
			const next = $.evolve({ percentileHighlight: index })
			return Option.isNone(picked) || picked.value === ($.props.search.percentile ?? "p90")
				? next
				: next.run(
						navigateTo($.props.service, {
							...$.props.search,
							percentile: picked.value === "p90" ? undefined : picked.value,
							metric: "duration",
						}),
					)
		},
		ArrowedPercentile: ($, { index }) =>
			$.evolve({ percentileHighlight: index }).run(
				focusToggleGroupItem("Percentile", index, McpServerMessage.CompletedFocusToggle()),
			),
		ClickedIdentity: ($, { value, index }) => {
			const next = $.evolve({ identityHighlight: index })
			return (value !== "ua" && value !== "info") || value === ($.props.search.identity ?? "ua")
				? next
				: next.run(
						navigateTo($.props.service, {
							...$.props.search,
							identity: value === "ua" ? undefined : value,
						}),
					)
		},
		ArrowedIdentity: ($, { index }) =>
			$.evolve({ identityHighlight: index }).run(
				focusToggleGroupItem("Client identity", index, McpServerMessage.CompletedFocusToggle()),
			),
		CompletedFocusToggle: ($) => $.model,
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
		// The box searches one server's tools: another server, or a new search from the URL, drops
		// what was typed and the debounce still pending for it.
		ReadRoute: ($, { key, q }) =>
			key === $.model.routeKey
				? $.model
				: $.evolve({
						routeKey: key,
						searchInput: q,
						searchVersion: Num.increment($.model.searchVersion),
					}),
		Ignored: ($) => $.model,
	},
	subscriptions: ($) => [
		reportBreadcrumbs([SERVERS_CRUMB, { label: $.props.service }]),
		Subscription.make("mcp-server-route", routeKeyOf($.props), (key) =>
			Stream.make(McpServerMessage.ReadRoute({ key, q: $.props.search.q ?? "" })),
		),
	],
	view: (h, model) => {
		const { search, context, service } = h.props
		const { queries } = h
		const timeZone = context.timeZone
		const resolved = AsyncResult.isSuccess(queries.window) ? queries.window.value : null
		const nowMs = resolved?.nowMs ?? 0
		const window = windowWordsOf(search, resolved?.window ?? null)
		const overview = resultFor(queries.overview, (value) => value.service === service)
		const data = AsyncResult.isSuccess(overview) ? overview.value : undefined
		const isNew = data !== undefined && window !== undefined && data.firstSpanMs >= window.startMs
		const description: ReadonlyArray<Segment<McpServerMessage>> =
			data === undefined || data.firstSpanMs === 0
				? ["MCP server"]
				: joinParts([
						...(data.protocolVersion === "" ? [] : [`MCP ${data.protocolVersion}`]),
						`${data.toolCount} ${data.toolCount === 1 ? "tool" : "tools"} called`,
						...(isNew
							? [
									h.span.children(
										"first MCP span ",
										ClockStamp(h, data.firstSpanMs, timeZone, nowMs),
									),
								]
							: []),
					])
		const widenText = widenLabel(resolved?.window ?? null, search)
		const chartEnv = (theme: ThemeColors): McpChartEnv<McpServerMessage> => ({
			charts: model.charts,
			theme,
			timeZone,
			onChart: (chartId, message) => McpServerMessage.GotChartMessage({ chartId, message }),
			spark: { color: resolveColor(theme, "--primary"), onMessage: () => McpServerMessage.Ignored() },
		})
		const body = matchRead<NonNullable<typeof data>, View.Content<McpServerMessage>>(overview, {
			onEmpty: () => ServerLoading(h),
			onFailure: (failure) => ServerError(h, { failure, onRetry: McpServerMessage.ClickedReload() }),
			onData: (response) => {
				if (window === undefined) return ServerLoading(h)
				if (response.allClients.length === 0)
					return QuietWindow(h, {
						service,
						window: windowPhrase(window),
						hasOtherSpans: response.methods.length > 0,
						connected: Arr.map(
							Arr.filter(response.clients, (client) => client.connects > 0),
							(client) => client.name,
						),
						widen: Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(widenText), (widenText) => ({
								onWiden: McpServerMessage.ClickedWiden(),
								label: widenText,
							})),
						),
					})
				return ChartsReady(h, queries.chartRuntime, queries.themeColors, (theme) =>
					ServerBody(h, overviewOf(response, nowMs), {
						env: chartEnv(theme),
						toolbar: Toolbar(
							h,
							search,
							model.searchInput,
							response.allClients,
							isRefreshing(overview),
						),
						scope: scopeText("all tools", {
							search: model.searchInput,
							client: search.client,
							kind: search.kind,
							isFailingOnly: search.failing === true,
						}),
						window,
						toolCount: response.toolCount,
						isFiltered: hasFilter(search, model.searchInput),
						isFailingOnly: search.failing === true,
						selectedClient: search.client,
						metric: search.metric ?? "calls",
						percentile: search.percentile ?? "p90",
						onSelectMetric: (metric) => McpServerMessage.ClickedMetric({ metric }),
						percentileToggle: Segmented(h, {
							label: "Percentile",
							value: search.percentile ?? "p90",
							highlightedIndex: model.percentileHighlight,
							items: PERCENTILE_ITEMS,
							onClick: (value, index) => McpServerMessage.ClickedPercentile({ value, index }),
							onArrow: (index) => McpServerMessage.ArrowedPercentile({ index }),
							className: "absolute top-3 right-5 p-px",
						}),
						clientIdentity: search.identity ?? "ua",
						clientToggle: Segmented(h, {
							label: "Client identity",
							value: search.identity ?? "ua",
							highlightedIndex: model.identityHighlight,
							items: IDENTITY_ITEMS,
							onClick: (value, index) => McpServerMessage.ClickedIdentity({ value, index }),
							onArrow: (index) => McpServerMessage.ArrowedIdentity({ index }),
						}),
						onOpenTool: (tool) => McpServerMessage.ClickedOpenTool({ tool }),
						onSelectClient: (client) =>
							McpServerMessage.PickedClient({
								value: search.client === client ? undefined : client,
							}),
						onOpenTraces: (href) => McpServerMessage.ClickedOpenTraces({ href }),
						tracesHref: (target) => tracesHref({ service, search, ...target }),
						nowMs,
					}),
				)
			},
		})
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					titleContent: ServerTitle(h, service, description),
					actions: TimeActions(h, {
						search,
						window: resolved?.window ?? null,
						isReloading: model.isReloading,
						onReset: McpServerMessage.ClickedResetTimeRange(),
						onReload: McpServerMessage.ClickedReload(),
						onPicked: (patch) => McpServerMessage.PickedTimeRange({ patch }),
						onRejected: McpServerMessage.RejectedTimeRange(),
					}),
					tabs: ServerTabs(h, search, service, "Server"),
					scrollClassName: "p-0",
				},
				[body],
			),
		)
	},
})

const Toolbar = (
	h: H,
	search: Search,
	searchInput: string,
	clients: ReadonlyArray<Readonly<{ name: string; kind: string; calls: number }>>,
	isWaiting: boolean,
) =>
	FilterToolbar(h, {
		search,
		clients,
		isWaiting,
		onPickClient: (value) => McpServerMessage.PickedClient({ value }),
		onPickKind: (value) => McpServerMessage.PickedKind({ value }),
		onToggleFailingOnly: McpServerMessage.ToggledFailingOnly(),
		nameSearch: {
			inputId: "mcp-tools-search",
			value: searchInput,
			onInput: (value) => McpServerMessage.ChangedSearchInput({ value }),
			onClear: McpServerMessage.ChangedSearchInput({ value: "" }),
		},
	})

export const mcpServerLayers = [
	ResolveMcpWindow.layer,
	GetMcpOverview.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshMcp.layer,
	...appRequestsLayer,
] as const

export const McpServerPage = McpServerPageNoDeps.pipe(Component.provide(mcpServerLayers))
