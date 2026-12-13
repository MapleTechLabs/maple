// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/agent-sessions/tools`: every tool the window's agents called. Search changes arrive as props. */
import { Command, Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { focusToggleGroupItem } from "@maple/views/kit/ToggleGroup"
import { Number as Num, Effect, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { nextSort, SortState } from "../../../kit/table-sort"
import { DEFAULT_TOOL_PRESET, toolSelection } from "../../../kit/tools/model"
import { TOOL_CHART_TOKENS } from "../../../kit/tools/plot"
import { AppRoute, hrefOf } from "../../../route"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { type AgentWindow, ResolveAgentWindow } from "../../../queries/agent-evals"
import {
	GetAgentFacets,
	GetAiToolBreakdowns,
	GetAiToolSeries,
	GetAiToolTotals,
	ReadAgentPresence,
} from "../../../queries/agent-tools"
import { RefreshAgentSessions, reloadSpin, resetSearch } from "../Parts"
import { type Search, ToolsMessage, ToolsModel, ToolsProps } from "./messages"
import { bucketSecondsOf, ToolsView } from "./ToolsView"

export const CompleteToolsReloadSpin = reloadSpin("agent-tools/CompleteReloadSpin", (version) =>
	ToolsMessage.CompletedReloadSpin({ version }),
)

export const DebounceToolsSearch = Command.make(
	"agent-tools/DebounceSearch",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), ToolsMessage.CompletedSearchDebounce({ version })),
)

type Resolved = AsyncResult.AsyncResult<AgentWindow, unknown>

/** A read's selection over the resolved window (`bare`: no filter, for the tab counts); none before it resolves. */
const selectionOf = (props: ToolsProps, window: Resolved, bare: boolean) =>
	AsyncResult.isSuccess(window)
		? {
				orgId: props.context.orgId,
				selection: toolSelection(bare ? {} : props.search, window.value.window),
			}
		: undefined

const seriesArgs = (props: ToolsProps, window: Resolved, isScope: boolean) =>
	AsyncResult.isSuccess(window)
		? {
				orgId: props.context.orgId,
				selection: toolSelection(props.search, window.value.window),
				bucketSeconds: bucketSecondsOf(window.value.window),
				isScope,
			}
		: undefined

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.AgentSessionTools({ search })), isReplace: false })

const ToolsDef = Html.component({
	name: "AgentToolsPage",
	props: ToolsProps,
	model: ToolsModel,
	message: ToolsMessage,
	queries: {
		window: {
			query: ResolveAgentWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_TOOL_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		series: {
			query: GetAiToolSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, false),
		},
		scopeSeries: {
			query: GetAiToolSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, true),
		},
		totals: {
			query: GetAiToolTotals,
			args: ({ props, queries }) => selectionOf(props, queries.window, false),
		},
		breakdowns: {
			query: GetAiToolBreakdowns,
			args: ({ props, queries }) => selectionOf(props, queries.window, false),
		},
		facets: {
			query: GetAgentFacets,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...queries.window.value.window }
					: undefined,
		},
		/** The tab counts read the bare window: the page's own reads when no filter is set. */
		tabTotals: {
			query: GetAiToolTotals,
			args: ({ props, queries }) => selectionOf(props, queries.window, true),
		},
		tabBreakdowns: {
			query: GetAiToolBreakdowns,
			args: ({ props, queries }) => selectionOf(props, queries.window, true),
		},
		presence: { query: ReadAgentPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: TOOL_CHART_TOKENS }) },
	},
})

/** The table's opening sort: calls, most first. */
export const DEFAULT_TOOLS_SORT: SortState = { key: "calls", dir: "desc" }

/** The page with the table opening on `initialSort` (the parity baselines draw sorted tables with it). */
export const makeToolsPage = (initialSort: SortState) =>
	ToolsDef.make({
		init: ($) =>
			$.set({
				searchInput: $.props.search.q ?? "",
				searchVersion: 0,
				lastSentQuery: $.props.search.q ?? "",
				routeQuery: $.props.search.q ?? "",
				refreshVersion: 0,
				isReloading: false,
				tableSort: initialSort,
				chart: Chart.init(),
				percentileHighlight: 0,
			}),
		update: {
			// The window re-reads up to now; a window that cannot move (a custom range) refetches its reads.
			ClickedReload: ($) => {
				const refreshVersion = Num.increment($.model.refreshVersion)
				return $.evolve({ refreshVersion, isReloading: true })
					.run(RefreshAgentSessions.make({}))
					.run(CompleteToolsReloadSpin.make({ version: refreshVersion }))
			},
			CompletedReloadSpin: ($, { version }) =>
				version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
			ClickedResetTimeRange: ($) => $.run(navigate(resetSearch($.props.search))),
			PickedTimeRange: ($, { patch }) => $.run(navigate({ ...$.props.search, ...patch })),
			RejectedTimeRange: ($) => $.model,
			ChangedSearchInput: ($, { value }) => {
				const searchVersion = Num.increment($.model.searchVersion)
				return $.evolve({ searchInput: value, searchVersion }).run(
					DebounceToolsSearch.make({ version: searchVersion }),
				)
			},
			CompletedSearchDebounce: ($, { version }) => {
				if (version !== $.model.searchVersion) return $.model
				const trimmed = Str.trim($.model.searchInput)
				const q = trimmed === "" ? undefined : trimmed
				return $.evolve({ lastSentQuery: q ?? "" }).run(navigate({ ...$.props.search, q }))
			},
			ToggledFailingOnly: ($) =>
				$.run(
					navigate({
						...$.props.search,
						failing: $.props.search.failing === true ? undefined : true,
					}),
				),
			ClickedMetric: ($, { metric }) =>
				$.run(navigate({ ...$.props.search, metric: metric === "calls" ? undefined : metric })),
			RemovedScopeChip: ($, { kind }) => $.run(navigate({ ...$.props.search, [kind]: undefined })),
			ClickedClearScope: ($) =>
				$.run(navigate({ ...$.props.search, tool: undefined, model: undefined })),
			ClickedTableSort: ($, { key }) =>
				$.evolve({ tableSort: nextSort($.model.tableSort, key, { stringKeys: ["key"] }) }),
			PickedFacet: ($, { facet, value }) => $.run(navigate({ ...$.props.search, [facet]: value })),
			// A press on the pressed percentile leaves the URL as it was.
			ClickedPercentile: ($, { percentile, index }) => {
				const next = $.evolve({ percentileHighlight: index })
				return percentile === ($.props.search.percentile ?? "p90")
					? next
					: next.run(
							navigate({
								...$.props.search,
								percentile: percentile === "p90" ? undefined : percentile,
							}),
						)
			},
			ArrowedPercentile: ($, { index }) =>
				$.evolve({ percentileHighlight: index }).run(
					focusToggleGroupItem("Percentile", index, ToolsMessage.CompletedFocusToggle()),
				),
			CompletedFocusToggle: ($) => $.model,
			GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
			GotSparkMessage: ($) => $.model,
			// A query the box did not send (a link, Back) replaces what is typed.
			ReadRouteQuery: ($, { q }) =>
				q === $.model.routeQuery
					? $.model
					: q === $.model.lastSentQuery
						? $.evolve({ routeQuery: q })
						: $.evolve({
								routeQuery: q,
								searchInput: q,
								lastSentQuery: q,
								searchVersion: Num.increment($.model.searchVersion),
							}),
		},
		subscriptions: ($) => [
			Subscription.make("agent-tools-route-query", $.props.search.q ?? "", (q) =>
				Stream.make(ToolsMessage.ReadRouteQuery({ q })),
			),
		],
		view: (h, model) => ToolsView(h, { props: h.props, model, queries: h.queries }),
	})

export const ToolsPageNoDeps = makeToolsPage(DEFAULT_TOOLS_SORT)

export const toolsLayers = [
	ResolveAgentWindow.layer,
	GetAiToolSeries.layer,
	GetAiToolTotals.layer,
	GetAiToolBreakdowns.layer,
	GetAgentFacets.layer,
	ReadAgentPresence.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshAgentSessions.layer,
	...appRequestsLayer,
] as const

export const ToolsPage = ToolsPageNoDeps.pipe(Component.provide(toolsLayers))
