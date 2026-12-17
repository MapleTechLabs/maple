// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/mcp-servers/$service/sessions`: a server's sessions. One instance across servers; route changes arrive as props. */
import { Component, Subscription, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { Number as Num, Option, Record, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { McpServersSearch } from "../../route/search"
import { appRequestsLayer, Navigate } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { GetMcpSessions, ResolveMcpWindow, type SessionsArgs } from "../../queries/mcp"
import { sessionsScreen } from "./data"
import type { McpChartEnv } from "./McpKit"
import { debounceSearch, OpenMcpConventions, RefreshMcp, reloadSpin, TimeMessages } from "./messages"
import {
	ChartsReady,
	FilterToolbar,
	isRefreshing,
	kindOf,
	matchRead,
	resultFor,
	ServerTabs,
	ServerTitle,
	TimeActions,
} from "./Parts"
import { SessionsBody } from "./SessionsView"
import {
	blankToUndefined,
	DEFAULT_MCP_PRESET,
	hrefOfView,
	type Search,
	SERVERS_CRUMB,
	serverCrumb,
	sessionHref,
	userHref,
	widenedSearch,
	widenLabel,
	windowArgs,
	windowPhrase,
	windowWordsOf,
} from "./shared"
import { NoSessionsState, QuietWindow, ServerError, SessionsLoading } from "./States"
import { MCP_CHART_TOKENS, scopeText } from "./view-data"

export const McpSessionsProps = nativePageProps({ service: Schema.String, search: McpServersSearch })
export type McpSessionsProps = typeof McpSessionsProps.Type

export const McpSessionsMessage = UiSchema.TaggedEnum({
	...TimeMessages,
	ClickedWiden: {},
	ClickedInstrument: {},
	ChangedSearchInput: { value: Schema.String },
	CompletedSearchDebounce: { version: Schema.Number },
	ToggledFailingOnly: {},
	PickedClient: { value: Schema.UndefinedOr(Schema.String) },
	PickedKind: { value: Schema.UndefinedOr(Schema.String) },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	/** The URL's server and search box now: a new one resets what is typed. */
	ReadRoute: { key: Schema.String, q: Schema.String },
})
export type McpSessionsMessage = typeof McpSessionsMessage.Type

export const CompleteMcpSessionsReloadSpin = reloadSpin("mcp/sessions/CompleteReloadSpin", (version) =>
	McpSessionsMessage.CompletedReloadSpin({ version }),
)
export const DebounceMcpSessionsSearch = debounceSearch("mcp/sessions/DebounceSearch", (version) =>
	McpSessionsMessage.CompletedSearchDebounce({ version }),
)

const Model = Schema.Struct({
	searchInput: Schema.String,
	searchVersion: Schema.Number,
	routeKey: Schema.String,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	charts: Schema.Record(Schema.String, Chart.Model),
})

const routeKeyOf = (props: McpSessionsProps) => `${props.service}\u0000${props.search.q ?? ""}`

/** The sessions read's inputs, in the Foldkit hub's key order. */
export const sessionsArgs = (
	orgId: string,
	service: string,
	search: Search,
	window: Parameters<typeof windowArgs>[0],
): SessionsArgs => ({
	orgId,
	...windowArgs(window),
	client: search.client,
	kind: search.kind,
	service,
	search: blankToUndefined(search.q),
	failingOnly: search.failing === true,
})

const McpSessionsDef = Html.component({
	name: "McpSessionsPage",
	props: McpSessionsProps,
	model: Model,
	message: McpSessionsMessage,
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
		sessions: {
			query: GetMcpSessions,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? sessionsArgs(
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

const navigateTo = (service: string, search: Search) =>
	Navigate.make({ url: hrefOfView({ _tag: "Sessions", service }, search), isReplace: false })

export const McpSessionsPageNoDeps = McpSessionsDef.make({
	init: ($) =>
		$.set({
			searchInput: $.props.search.q ?? "",
			searchVersion: 0,
			routeKey: routeKeyOf($.props),
			refreshVersion: 0,
			isReloading: false,
			charts: {},
		}),
	update: {
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshMcp.make({}))
				.run(CompleteMcpSessionsReloadSpin.make({ version: refreshVersion }))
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
		ClickedInstrument: ($) => $.run(OpenMcpConventions.make({})),
		ChangedSearchInput: ($, { value }) => {
			const searchVersion = Num.increment($.model.searchVersion)
			return $.evolve({ searchInput: value, searchVersion }).run(
				DebounceMcpSessionsSearch.make({ version: searchVersion }),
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
		// The box searches one server's sessions: another server, or a new search from the URL,
		// drops what was typed and the debounce still pending for it.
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
		reportBreadcrumbs([SERVERS_CRUMB, serverCrumb($.props.service), { label: "Sessions" }]),
		Subscription.make("mcp-sessions-route", routeKeyOf($.props), (key) =>
			Stream.make(McpSessionsMessage.ReadRoute({ key, q: $.props.search.q ?? "" })),
		),
	],
	view: (h, model) => {
		const { search, context, service } = h.props
		const { queries } = h
		const timeZone = context.timeZone
		const resolved = AsyncResult.isSuccess(queries.window) ? queries.window.value : null
		const nowMs = resolved?.nowMs ?? 0
		const window = windowWordsOf(search, resolved?.window ?? null)
		const sessions = resultFor(queries.sessions, (value) => value.service === service)
		const data = AsyncResult.isSuccess(sessions) ? sessions.value : undefined
		const description = [
			data === undefined || data.totals.sessions === 0
				? "MCP sessions"
				: `${data.totals.sessions.toLocaleString()} ${data.totals.sessions === 1 ? "session" : "sessions"} · ${data.totals.calls.toLocaleString()} ${data.totals.calls === 1 ? "tool call" : "tool calls"}`,
		]
		const widenText = widenLabel(resolved?.window ?? null, search)
		const chartEnv = (theme: ThemeColors): McpChartEnv<McpSessionsMessage> => ({
			charts: model.charts,
			theme,
			timeZone,
			onChart: (chartId, message) => McpSessionsMessage.GotChartMessage({ chartId, message }),
			spark: { color: resolveColor(theme, "--primary"), onMessage: () => McpSessionsMessage.Ignored() },
		})
		const body = matchRead<NonNullable<typeof data>, View.Content<McpSessionsMessage>>(sessions, {
			onEmpty: () => SessionsLoading(h),
			onFailure: (failure) =>
				ServerError(h, {
					failure,
					onRetry: McpSessionsMessage.ClickedReload(),
					title: "Couldn't load MCP sessions",
				}),
			onData: (response) => {
				if (window === undefined) return SessionsLoading(h)
				const screen = sessionsScreen(response)
				if (screen === "quiet")
					return QuietWindow(h, {
						service,
						window: windowPhrase(window),
						hasOtherSpans: response.otherRequests > 0,
						widen: Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(widenText), (widenText) => ({
								onWiden: McpSessionsMessage.ClickedWiden(),
								label: widenText,
							})),
						),
					})
				if (screen === "noSessions")
					return NoSessionsState(h, {
						service,
						onInstrument: McpSessionsMessage.ClickedInstrument(),
					})
				return ChartsReady(h, queries.chartRuntime, queries.themeColors, (theme) =>
					SessionsBody(h, response, {
						env: chartEnv(theme),
						toolbar: FilterToolbar(h, {
							search,
							clients: response.allClients,
							isWaiting: isRefreshing(sessions),
							onPickClient: (value) => McpSessionsMessage.PickedClient({ value }),
							onPickKind: (value) => McpSessionsMessage.PickedKind({ value }),
							onToggleFailingOnly: McpSessionsMessage.ToggledFailingOnly(),
							nameSearch: {
								inputId: "mcp-sessions-search",
								placeholder: "Session id or user id…",
								value: model.searchInput,
								onInput: (value) => McpSessionsMessage.ChangedSearchInput({ value }),
								onClear: McpSessionsMessage.ChangedSearchInput({ value: "" }),
							},
						}),
						scope: scopeText("all sessions", {
							search: model.searchInput,
							client: search.client,
							kind: search.kind,
							isFailingOnly: search.failing === true,
						}),
						isWaiting: isRefreshing(sessions),
						isFailingOnly: search.failing === true,
						sessionHref: (sessionId) => sessionHref(service, sessionId, search),
						userHref: (userId) => userHref(userId, search),
						nowMs,
						timeZone,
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
						onReset: McpSessionsMessage.ClickedResetTimeRange(),
						onReload: McpSessionsMessage.ClickedReload(),
						onPicked: (patch) => McpSessionsMessage.PickedTimeRange({ patch }),
						onRejected: McpSessionsMessage.RejectedTimeRange(),
					}),
					tabs: ServerTabs(h, search, service, "Sessions"),
					scrollClassName: "p-0",
				},
				[body],
			),
		)
	},
})

export const mcpSessionsLayers = [
	ResolveMcpWindow.layer,
	GetMcpSessions.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshMcp.layer,
	OpenMcpConventions.layer,
	...appRequestsLayer,
] as const

export const McpSessionsPage = McpSessionsPageNoDeps.pipe(Component.provide(mcpSessionsLayers))
