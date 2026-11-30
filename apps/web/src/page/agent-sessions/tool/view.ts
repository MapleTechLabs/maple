import { formatNumber, pluralize } from "@maple/ui/lib/format"
import { fillSeriesBuckets, scopeSummary } from "@maple/web-data/lib/tool-analytics"
import { Option, Array as Arr } from "effect"
import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { ResolveThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { errorState } from "@maple/views/ui/error-state"
import { skeleton } from "@maple/views/ui/skeleton"
import { timestamp } from "@maple/views/ui/timestamp"
import { typography } from "@maple/views/ui/typography"
import { relativeTime } from "../../kit/relative-time"
import type { PageViewInputs } from "../../contract"
import { dashboardPage } from "../../kit/dashboard-page"
import { detailTitle, detailTitleSkeleton } from "../../kit/detail-header"
import { timeControls } from "../../kit/time-controls"
import * as TimeRangePicker from "../../kit/time-range-picker"
import { DEFAULT_TOOL_PRESET, type ToolSeriesPoint, type TotalsResult } from "../../kit/tools/model"
import { scopeRow } from "../../kit/tools/scope-row"
import { facetSelect, toolFilterToolbar } from "../../kit/tools/toolbar"
import { SESSIONS_LIMIT } from "./command"
import { Message } from "./message"
import type { Model } from "./model"
import { rangeOf } from "./update"
import { detailCharts, GRID_TOKENS } from "./view-charts"
import { errorsTable, prepare } from "./view-errors"
import * as ErrorModal from "./error-modal-model"
import * as ErrorModalView from "./view-error-modal"
import { sessionsPanel } from "./view-sessions"
import { vstack } from "@maple/views/ui/stack"
import { chartBucketSecondsBetween } from "@maple/views/lib/infra-chart-units"

type H = HtmlBuilder<Message>

const failureOf = <A>(data: AsyncData.AsyncData<A, LoadFailure>): LoadFailure | undefined =>
	Option.getOrUndefined(AsyncData.getError(data))

const isPendingFirst = <A>(data: AsyncData.AsyncData<A, LoadFailure>): boolean =>
	!AsyncData.hasData(data) && failureOf(data) === undefined

/** The tool's name, what it does, then its call counts and when it was first and last called. */
const toolTitle = (h: H, model: Model, totals: TotalsResult, timeZone: string): Html => {
	const { current } = totals
	const subtitle: ReadonlyArray<Html | string> = [
		`${formatNumber(current.calls)} ${pluralize(current.calls, "call")} in ${formatNumber(current.sessions)} ${pluralize(current.sessions, "session")}`,
		...(totals.firstSeen > 0
			? [
					" · ",
					timestamp(h, {
						value: totals.firstSeen,
						timeZone,
						nowMs: model.nowMs,
						prefix: "first seen",
					}),
				]
			: []),
		...(totals.lastSeen > 0
			? [
					" · ",
					relativeTime(h, {
						value: totals.lastSeen,
						nowMs: model.nowMs,
						timeZone,
						variant: "orDate",
						prefix: "last call",
					}),
				]
			: []),
	]
	return detailTitle(h, {
		kind: ["Agent tool"],
		title: [model.toolName],
		mono: true,
		description: totals.description === undefined ? undefined : [totals.description],
		meta: [typography(h, { size: "ui", tone: "muted", mono: true, as: "p" }, subtitle)],
	})
}

/** The page title: the tool's header once its totals load. */
export const toolTitleContent = (h: H, model: Model, timeZone: string): Html =>
	AsyncData.matchData(model.totals.data, {
		onEmpty: () => detailTitleSkeleton(h),
		onFailure: () => detailTitle(h, { kind: ["Agent tool"], title: [model.toolName], mono: true }),
		onData: (totals) => toolTitle(h, model, totals, timeZone),
	})

const toolbar = (h: H, model: Model, isWaiting: boolean): Html => {
	const facets = Option.getOrUndefined(AsyncData.getData(model.facets.data))
	const select = (
		facet: "service" | "model" | "env",
		options: ReadonlyArray<{ name: string; count: number }>,
	) =>
		facetSelect(h, {
			label: facet,
			value: model.search[facet],
			options,
			model:
				facet === "service"
					? model.serviceSelect
					: facet === "model"
						? model.modelSelect
						: model.envSelect,
			toMessage: (message) => Message.GotFacetSelectMessage({ facet, message }),
		})
	return toolFilterToolbar(h, {
		selects: [
			select("service", facets?.services ?? []),
			select("model", facets?.models ?? []),
			select("env", facets?.environments ?? []),
		],
		isFailingOnly: model.search.failing === true,
		onToggleFailingOnly: Message.ToggledFailingOnly(),
		isWaiting,
	})
}

const toTimePicker = (message: TimeRangePicker.Message) => Message.GotTimePickerMessage({ message })

const timeActions = (h: H, model: Model): Html =>
	timeControls(h, {
		search: model.search,
		defaultPreset: DEFAULT_TOOL_PRESET,
		window: model.window,
		onReset: Message.ClickedResetTimeRange(),
		onReload: Message.ClickedReload(),
		isReloading: model.isReloading,
		trigger: (label) =>
			h.submodel({
				slotId: "agent-tool-time-range-picker",
				model: model.timePicker,
				view: TimeRangePicker.view,
				toParentMessage: toTimePicker,
				viewInputs: {
					label,
					selectedPreset:
						model.search.timePreset ??
						(model.search.startTime === undefined ? DEFAULT_TOOL_PRESET : undefined),
					presets: TimeRangePicker.PRESET_VALUES,
				},
			}),
	})

const loadedView = (h: H, model: Model, totals: TotalsResult, timeZone: string, isRoute: boolean): Html => {
	const { window, themeColors } = model
	if (window === null || themeColors === null) return h.empty
	const isWaiting = AsyncData.isRefreshing(model.totals.data)
	const range = rangeOf(window)
	const series = Option.match(AsyncData.getData(model.series.data), {
		onNone: (): ReadonlyArray<ToolSeriesPoint> => [],
		// The route fills empty buckets; the lab hands the view its fixture's series as they are.
		onSome: (value) =>
			isRoute
				? fillSeriesBuckets(
						value.data,
						range.startMs,
						range.endMs,
						chartBucketSecondsBetween(range.startMs, range.endMs),
					)
				: value.data,
	})
	const sessions = AsyncData.getOrElse(model.sessions.data, () => ({ data: [] })).data
	return vstack(h, {}, [
		// The route puts the title in the page header; the lab draws it here.
		...(isRoute ? [] : [h.div([h.Class("px-6 pt-5 pb-4")], [toolTitle(h, model, totals, timeZone)])]),
		toolbar(h, model, isWaiting),
		scopeRow(h, {
			chips: model.search.model === undefined ? [] : [{ kind: "model", value: model.search.model }],
			summary: scopeSummary(totals.current, totals.current.calls, model.toolName),
			onRemove: () => Message.RemovedModelChip(),
			onClearAll: Message.RemovedModelChip(),
		}),
		detailCharts(h, { series, charts: model.charts, theme: themeColors, timeZone, isWaiting }),
		errorsTable(h, {
			rows: AsyncData.getOrElse(model.errors.data, () => ({ data: [] })).data,
			tool: model.toolName,
			toolCalls: totals.current.calls,
			range,
			selected: model.search.error,
			sort: model.errorsSort,
			isExpanded: model.isErrorsExpanded,
			isLoading: isPendingFirst(model.errors.data),
			failure: failureOf(model.errors.data),
			isWaiting,
			nowMs: model.nowMs,
			timeZone,
		}),
		sessionsPanel(h, {
			rows: sessions,
			tool: model.toolName,
			isCapped: sessions.length >= SESSIONS_LIMIT,
			isLoading: isPendingFirst(model.sessions.data),
			failure: failureOf(model.sessions.data),
			isWaiting,
			nowMs: model.nowMs,
			timeZone,
		}),
		errorModalView(h, model, totals, range, timeZone),
	])
}

/** Mounted from the row, so a stale `?error=` the window no longer holds opens nothing. */
const errorModalView = (
	h: H,
	model: Model,
	totals: TotalsResult,
	range: Readonly<{ startMs: number; endMs: number }>,
	timeZone: string,
): Html => {
	const rows = AsyncData.getOrElse(model.errors.data, () => ({ data: [] })).data
	const prepared = prepare(rows, range).rows
	const selected = Option.flatMap(
		Arr.findFirstIndex(prepared, (row) => row.fingerprint === model.errorModal.fingerprint),
		(index) => Option.map(Arr.get(prepared, index), (group) => ({ index, group })),
	)
	return h.submodel({
		slotId: "agent-tool-error-modal-root",
		model: model.errorModal,
		view: ErrorModalView.view,
		toParentMessage: (message: ErrorModal.Message) => Message.GotErrorModalMessage({ message }),
		viewInputs: {
			inputs: Option.match(selected, {
				onNone: () => undefined,
				onSome: ({ index, group }) => ({
					tool: model.toolName,
					group,
					position: { index, total: prepared.length },
					toolFailures: Arr.reduce(rows, 0, (sum, row) => sum + row.calls),
					toolCalls: totals.current.calls,
					range,
					session: model.search.session,
					variant: model.search.variant,
					timeZone,
					nowMs: model.nowMs,
				}),
			}),
		},
	})
}

const loadingView = (h: H): Html =>
	vstack(h, { gap: "5", className: "p-6" }, [
		skeleton(h, "h-14 w-full max-w-2xl"),
		skeleton(h, "h-64"),
		skeleton(h, "h-64"),
	])

/** The page over the totals read; the lab draws it without the route's time controls. */
export const toolDetailBody = (
	h: H,
	model: Model,
	options: Readonly<{ timeZone: string; isRoute: boolean }>,
): Html =>
	AsyncData.matchData(model.totals.data, {
		onEmpty: () => loadingView(h),
		onFailure: (failure) => errorState(h, { failure, title: `Couldn't load ${model.toolName}` }),
		onData: (totals) =>
			model.themeColors === null || model.chartRuntime._tag === "Loading"
				? loadingView(h)
				: loadedView(h, model, totals, options.timeZone, options.isRoute),
	})

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) =>
	h.div(
		[h.Class("contents"), h.OnMount(ResolveThemeColors({ tokens: GRID_TOKENS }))],
		[
			dashboardPage(
				h,
				{
					titleContent: toolTitleContent(h, model, inputs.context.timeZone),
					actions: timeActions(h, model),
					scrollClassName: "p-0",
				},
				[toolDetailBody(h, model, { timeZone: inputs.context.timeZone, isRoute: true })],
			),
		],
	),
)
