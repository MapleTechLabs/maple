/**
 * One tile of the open board: it reads its own planned request (and a stat's sparkline series),
 * and keeps its chart's interaction state, its table sort and its error details. The page plans
 * the request and hears what its menu picks.
 */
import { DashboardSectionSchema, DashboardWidgetSchema } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Menu, type MenuEvents } from "@maple/views/kit/Menu"
import { type MenuEntry, type MenuItemEntry, MenuView } from "@maple/views/kit/MenuView"
import * as AsyncData from "@maple/views/data/async-data"
import { Array as Arr, Option, Record as Rec, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { dataStateOf, type RequestSlots } from "../model/kit/data-state"
import { isShareSupported } from "../kit/share-support"
import {
	dataSourceTransform,
	PlannedRequest,
	readWindowOf,
	toReadyData,
	WidgetGate,
} from "../model/kit/widget-data"
import { chartCategoryOf } from "../model/kit/chart-registry"
import { moveValue } from "./lib/move-target"
import { isAlertable } from "./lib/widget-actions"
import { GatedMenuEntries } from "../../../kit/GatedControl"
import { ReadTemplateTile } from "../../../queries/dashboard-templates"
import { ErrorDetails } from "../kit/ErrorDetails"
import { TableSort, widgetTile } from "../kit/tiles"
import { CHART_WIDGETS } from "../kit/tiles-chart"
import { deployIdentityOf, deployScopeOf, exemplarIdentityOf, exemplarScopeOf } from "../kit/tile-overlays"
import { tileMarkers } from "../kit/tile-overlay-view"
import { GetCommitDetail } from "../../../kit/CommitCard"
import { markerShas } from "../../../kit/service-metrics/markers"
import type { CommitData } from "../../../kit/service-metrics/points"
import { ReadTileDeploys, ReadTileExemplars, type TileDeploy } from "../../../queries/dashboard-overlays"

const ResolvedVariable = Schema.Struct({
	value: Schema.String,
	isAll: Schema.Boolean,
	options: Schema.mutable(Schema.Array(Schema.String)),
})

export const ViewTileProps = Schema.Struct({
	orgId: Schema.String,
	widget: DashboardWidgetSchema,
	/** What the tile asked for; `null` until it is revealed. */
	gate: Schema.NullOr(WidgetGate),
	sparkGate: Schema.NullOr(WidgetGate),
	/** The Reload generation: an explicit Reload reads a window again even when its key is unchanged. */
	generation: Schema.Number,
	isEdit: Schema.Boolean,
	grants: Schema.Array(Policy.PermissionName),
	/** The "Move to" targets, while editing. */
	sections: Schema.Array(DashboardSectionSchema),
	/** The board's share links are read: "Embed chart" joins the menu. */
	isSharesLoaded: Schema.Boolean,
	nowMs: Schema.NullOr(Schema.Number),
	timeZone: Schema.String,
	themeColors: Schema.NullOr(ThemeColors),
	chartRuntime: ChartRuntime,
	variables: Schema.Record(Schema.String, Schema.UndefinedOr(ResolvedVariable)),
	/** The menu starts open (a lab or parity state). */
	isMenuInitiallyOpen: Schema.Boolean,
	/** Drawn inside the full-width inspect dialog: hides the Expand menu item and linked cursor. */
	isExpanded: Schema.optionalKey(Schema.Boolean),
})
export type ViewTileProps = typeof ViewTileProps.Type

export const ViewTileModel = Schema.Struct({
	chart: Chart.Model,
	sparklineChart: Chart.Model,
	tableSort: TableSort,
	isDetailsOpen: Schema.Boolean,
	/** The widget menu is open: the header stays visible while it is. */
	isMenuOpen: Schema.Boolean,
	/** The requests whose answers the tile last settled on: a re-plan under the same key keeps them. */
	answered: Schema.Struct({
		data: Schema.NullOr(PlannedRequest),
		spark: Schema.NullOr(PlannedRequest),
		deploys: Schema.NullOr(PlannedRequest),
		exemplars: Schema.NullOr(PlannedRequest),
	}),
})

export const ViewTileMessage = UiSchema.TaggedEnum({
	GotChartMessage: { message: Chart.Message },
	GotSparklineChartMessage: { message: Chart.Message },
	ClickedSortColumn: { field: Schema.String, isText: Schema.Boolean },
	ChangedDetailsOpen: { open: Schema.Boolean },
	ChangedMenuOpen: { open: Schema.Boolean },
	/** A menu pick (edit, clone, alert, embed, delete, or a "Move to" value). */
	PickedAction: { value: Schema.String },
	ClickedNarrowRange: {},
	ClickedReloadPage: {},
	/** "Try again" on a failed tile. */
	ClickedRetry: {},
	/** An exemplar dot over the plot: its trace opens. */
	ClickedExemplar: { traceId: Schema.String, spanId: Schema.String },
	/** A query settled on the current request. */
	SettledQuery: { query: Schema.Literals(["data", "spark", "deploys", "exemplars"]) },
})
type Msg = typeof ViewTileMessage.Type

/** What the tile tells the page: a menu pick, a narrowing, a reload of the page or of its data. */
export const ViewTileEvents = UiSchema.TaggedEnum({
	PickedAction: { value: Schema.String },
	NarrowedRange: {},
	RequestedReloadPage: {},
	RequestedReload: {},
	OpenedTrace: { traceId: Schema.String, spanId: Schema.String },
})
export type ViewTileEvents = typeof ViewTileEvents.Type

type Answered = typeof ViewTileModel.Type.answered

/**
 * The gate's request at this generation; one under the key already answered reads as answered, so a
 * width that keeps the key reads nothing new. While it reads, the query keeps the last answer.
 */
const pinnedRequestOf = (gate: ViewTileProps["gate"], answered: Answered[keyof Answered]) =>
	gate?._tag !== "Request"
		? Option.none()
		: Option.some(answered !== null && answered.key === gate.request.key ? answered : gate.request)

const argsOf = (gate: ViewTileProps["gate"], answered: Answered[keyof Answered], generation: number) =>
	Option.getOrUndefined(
		Option.map(pinnedRequestOf(gate, answered), (request) => ({ ...request, generation })),
	)

const settledOn = (query: keyof Answered) => (result: AsyncResult.AsyncResult<unknown, unknown>) =>
	AsyncResult.isSuccess(result) && !result.waiting ? ViewTileMessage.SettledQuery({ query }) : undefined

type QueryArgs = { readonly props: ViewTileProps; readonly model: typeof ViewTileModel.Type }

/**
 * The request the tile's plot overlays read off: the one its data reads, so a width that keeps the
 * key re-reads no overlay either and the exemplars sit on the buckets the chart draws. None on a
 * board being edited: the markers' hover cards would sit under the drag.
 */
const overlayRequestOf = ({ props, model }: QueryArgs) =>
	props.isEdit ? Option.none() : pinnedRequestOf(props.gate, model.answered.data)

const categoryOf = (widget: ViewTileProps["widget"]) =>
	widget.visualization === "chart"
		? chartCategoryOf(widget.display.chartId ?? CHART_WIDGETS.chart.defaultChartId)
		: undefined

const isTimeseries = (widget: ViewTileProps["widget"]): boolean => {
	const category = categoryOf(widget)
	return category === "line" || category === "area" || category === "bar"
}

/** The deploys of the one service a timeseries tile is scoped to (`deployScopeOf`). */
const deployArgsOf = (args: QueryArgs) =>
	Option.getOrUndefined(
		Option.map(
			Option.flatMap(
				Option.filter(overlayRequestOf(args), () => isTimeseries(args.props.widget)),
				deployScopeOf,
			),
			(scope) => ({ orgId: args.props.orgId, generation: args.props.generation, ...scope }),
		),
	)

/** The exemplars a metric tile asked for (`exemplarScopeOf`). */
const exemplarArgsOf = (args: QueryArgs) =>
	Option.getOrUndefined(
		Option.map(
			Option.flatMap(overlayRequestOf(args), (request) =>
				exemplarScopeOf(args.props.widget, categoryOf(args.props.widget), request),
			),
			(scope) => ({ orgId: args.props.orgId, generation: args.props.generation, ...scope }),
		),
	)

/** The tile's plot may get overlays: its chart reports its plot from the first render. */
const readsOverlays = (args: QueryArgs): boolean =>
	deployArgsOf(args) !== undefined || exemplarArgsOf(args) !== undefined

const EMPTY_ROWS: ReadonlyArray<Readonly<Record<string, unknown>>> = []

/** The rows the tile charts, once its data answered. */
const chartRowsOf = (props: ViewTileProps, data: AsyncResult.AsyncResult<unknown, unknown>) => {
	if (!AsyncResult.isSuccess(data)) return EMPTY_ROWS
	const ready = toReadyData(data.value, dataSourceTransform(props.widget.dataSource))
	return ready._tag === "Rows" ? ready.rows : EMPTY_ROWS
}

/**
 * An overlay read's rows for the request it reads off (`overlayRequestOf`). An answer kept while a
 * read for something else loads (another service, another query) draws nothing; one kept for the
 * same thing stays, as the chart's does across a moved window or a Reload.
 */
const overlayRowsOf = <A>(
	result: AsyncResult.AsyncResult<ReadonlyArray<A>, unknown>,
	answered: Answered[keyof Answered],
	current: Option.Option<PlannedRequest>,
	identityOf: (request: PlannedRequest) => Option.Option<string>,
): ReadonlyArray<A> => {
	if (!AsyncResult.isSuccess(result)) return []
	if (!result.waiting) return result.value
	const kept = Option.flatMap(Option.fromNullishOr(answered), identityOf)
	const isSameRead =
		Option.isSome(kept) &&
		Option.getOrNull(kept) === Option.getOrNull(Option.flatMap(current, identityOf))
	return isSameRead ? result.value : []
}

/** The deploys the tile marks: the view and the commit lookups read the same rows. */
const shownDeploysOf = (
	args: QueryArgs,
	deploys: AsyncResult.AsyncResult<ReadonlyArray<TileDeploy>, unknown>,
): ReadonlyArray<TileDeploy> =>
	overlayRowsOf(deploys, args.model.answered.deploys, overlayRequestOf(args), deployIdentityOf)

const ViewTileDef = Html.component({
	name: "DashboardViewTile",
	props: ViewTileProps,
	model: ViewTileModel,
	message: ViewTileMessage,
	events: ViewTileEvents,
	queries: {
		data: {
			query: ReadTemplateTile,
			args: ({ props, model }: QueryArgs) => argsOf(props.gate, model.answered.data, props.generation),
			onChange: settledOn("data"),
		},
		spark: {
			query: ReadTemplateTile,
			args: ({ props, model }: QueryArgs) =>
				argsOf(props.sparkGate, model.answered.spark, props.generation),
			onChange: settledOn("spark"),
		},
		deploys: { query: ReadTileDeploys, args: deployArgsOf, onChange: settledOn("deploys") },
		// Every sha a marker's label or its hover card names.
		commits: {
			queryMany: GetCommitDetail,
			args: ({ props, model, queries }) =>
				Arr.map(
					markerShas(
						tileMarkers(
							shownDeploysOf({ props, model }, queries.deploys),
							chartRowsOf(props, queries.data),
							{},
						),
					),
					(sha) => ({ orgId: props.orgId, sha }),
				),
		},
		exemplars: { query: ReadTileExemplars, args: exemplarArgsOf, onChange: settledOn("exemplars") },
	},
})

type Impl = Parameters<typeof ViewTileDef.make>[0]
type H = Parameters<Impl["view"]>[0]
type Queries = H["queries"]
type Widget = ViewTileProps["widget"]

/** A commit lookup as the marker card reads it: loading until it answers, its failure by tag. */
const commitDataOf = (result: Queries["commits"][number]["result"]): CommitData =>
	AsyncResult.matchWithError(result, {
		onInitial: (): CommitData => AsyncData.Loading(),
		onError: (error): CommitData => AsyncData.Failure({ error }),
		onDefect: (): CommitData => AsyncData.Failure({ error: { tag: "" } }),
		onSuccess: ({ value }): CommitData => AsyncData.Success({ data: value }),
	})

const DEFECT = { title: null, message: "The widget's data could not be read", kind: "runtime" } as const

/**
 * One query's answer as the request slot the shared `dataStateOf` reads. A last answer kept while
 * a different query loads is not shown: the tile loads afresh, as only a new window keeps its data.
 */
const slotsOf = (
	gate: ViewTileProps["gate"],
	answered: Answered[keyof Answered],
	result: Queries["data"],
): RequestSlots => {
	if (gate?._tag !== "Request") return {}
	const key = gate.request.key
	const isOtherQuery =
		AsyncResult.isSuccess(result) &&
		result.waiting &&
		answered !== null &&
		answered.shape !== gate.request.shape
	const data: Queries["data"] = isOtherQuery ? AsyncResult.initial(true) : result
	return {
		[key]: {
			key,
			data: AsyncResult.matchWithError(data, {
				onInitial: () => AsyncData.Loading(),
				onError: (error) => AsyncData.Failure({ error }),
				onDefect: () => AsyncData.Failure({ error: DEFECT }),
				onSuccess: ({ value }) => AsyncData.Success({ data: value }),
			}),
		},
	}
}

/** A column header click: a new column sorts by its natural direction, the same one flips then clears. */
const nextSort = (current: TableSort, field: string, isText: boolean): TableSort =>
	current.key === field
		? current.dir === "asc"
			? { key: null, dir: current.dir }
			: { key: field, dir: "asc" }
		: { key: field, dir: isText ? "asc" : "desc" }

/** "Embed chart"; a widget a shared view cannot render keeps it, disabled, with the reason. */
const embedEntry = (widget: Widget): MenuItemEntry<Msg> =>
	isShareSupported(widget.dataSource)
		? { _tag: "Item", value: "embed", label: "Embed chart", icon: "CodeIcon" }
		: {
				_tag: "Item",
				value: "embed",
				label: "Embed chart",
				icon: "CodeIcon",
				isDisabled: true,
				tooltip: { content: ["This widget can't be shown in shared views"], side: "left" },
			}

/** Ungrouped, then every `Group · Tab`; where it lives now is disabled. */
const moveToEntry = (sections: ViewTileProps["sections"], widget: Widget): MenuEntry<Msg> => ({
	_tag: "Submenu",
	value: "move",
	label: "Move to",
	icon: "LayersIcon",
	separatorAfter: 0,
	entries: [
		{
			_tag: "Item",
			value: moveValue(null),
			label: "Ungrouped",
			isDisabled: widget.sectionId === undefined || widget.tabId === undefined,
		},
		...Arr.flatMap(sections, (section) =>
			Arr.map(section.tabs, (tab): MenuItemEntry<Msg> => ({
				_tag: "Item",
				value: moveValue({ sectionId: section.id, tabId: tab.id }),
				label: section.tabs.length === 1 ? section.title : `${section.title} · ${tab.title}`,
				isDisabled: widget.sectionId === section.id && widget.tabId === tab.id,
			})),
		),
	],
})

export const menuEntriesOf = (props: ViewTileProps): ReadonlyArray<MenuEntry<Msg>> => {
	const { isEdit, widget, sections } = props
	return [
		...(props.isExpanded === true
			? []
			: [{ _tag: "Item", value: "expand", label: "Expand", icon: "MaximizeIcon" } as const]),
		...(isEdit
			? [
					{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon" } as const,
					{ _tag: "Item", value: "clone", label: "Clone", icon: "CopyIcon" } as const,
				]
			: []),
		...(isEdit && sections.length > 0 ? [moveToEntry(sections, widget)] : []),
		...(isAlertable(widget)
			? [{ _tag: "Item", value: "alert", label: "Create alert", icon: "BellIcon" } as const]
			: []),
		...(props.isSharesLoaded ? GatedMenuEntries(props, "dashboards:share", [embedEntry(widget)]) : []),
		...(isEdit
			? [
					{ _tag: "Separator" } as const,
					{
						_tag: "Item",
						value: "delete",
						label: "Delete",
						icon: "TrashIcon",
						variant: "destructive",
					} as const,
				]
			: []),
	]
}

const menuEventOf = (event: MenuEvents): Msg | undefined =>
	event._tag === "SelectedItem" || event._tag === "SelectedSubmenuItem"
		? ViewTileMessage.PickedAction({ value: event.value })
		: event._tag === "ChangedOpen"
			? ViewTileMessage.ChangedMenuOpen({ open: event.open })
			: undefined

const domIdOf = (props: ViewTileProps): string =>
	props.isExpanded === true ? `${props.widget.id}-expanded` : props.widget.id

/** The tile's "Widget actions" kebab. */
const WidgetMenu = (h: H, props: ViewTileProps) => {
	const entries = menuEntriesOf(props)
	if (entries.length === 0) return null
	const domId = domIdOf(props)
	return Menu(h, {
		key: `widget-menu-${domId}`,
		props: {
			id: `dashboard-widget-menu-${domId}`,
			align: "end",
			initialOpen: props.isMenuInitiallyOpen,
			reportsOpen: true,
		},
		onEmit: menuEventOf,
		view: (menu) =>
			MenuView(h, menu, {
				entries,
				className: "w-max",
				toView: ({ trigger, withTrigger }) =>
					h.div
						.class("contents")
						.children(
							withTrigger(
								trigger(
									Button(h, { variant: "ghost", size: "icon-xs" }, [
										Icon(h, "DotsVerticalIcon"),
									]),
								).attr("aria-label", "Widget actions"),
							),
						),
			}),
	})
}

export const ViewTile = ViewTileDef.make({
	init: ($) =>
		$.set({
			chart: Chart.init(),
			sparklineChart: Chart.init(),
			tableSort: { key: null, dir: "desc" },
			isDetailsOpen: false,
			isMenuOpen: $.props.isMenuInitiallyOpen,
			answered: { data: null, spark: null, deploys: null, exemplars: null },
		}),
	update: {
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
		GotSparklineChartMessage: ($, { message }) =>
			$.evolve({ sparklineChart: Chart.update($.model.sparklineChart, message) }),
		ClickedSortColumn: ($, { field, isText }) =>
			$.evolve({ tableSort: nextSort($.model.tableSort, field, isText) }),
		ChangedDetailsOpen: ($, { open }) => $.evolve({ isDetailsOpen: open }),
		ChangedMenuOpen: ($, { open }) => $.evolve({ isMenuOpen: open }),
		SettledQuery: ($, { query }) => {
			// Each read settles on the request it issued: a resize under the answered key keeps that one.
			const settled =
				query === "deploys" || query === "exemplars"
					? overlayRequestOf({ props: $.props, model: $.model })
					: query === "spark"
						? pinnedRequestOf($.props.sparkGate, $.model.answered.spark)
						: pinnedRequestOf($.props.gate, $.model.answered.data)
			return Option.match(settled, {
				onNone: () => $.model,
				onSome: (request) => $.evolve({ answered: { ...$.model.answered, [query]: request } }),
			})
		},
		PickedAction: ($, { value }) => $.emit(ViewTileEvents.PickedAction({ value })),
		ClickedNarrowRange: ($) => $.emit(ViewTileEvents.NarrowedRange()),
		ClickedReloadPage: ($) => $.emit(ViewTileEvents.RequestedReloadPage()),
		ClickedRetry: ($) => $.emit(ViewTileEvents.RequestedReload()),
		// A dot always names a sampled trace; an empty id has no trace to open.
		ClickedExemplar: ($, exemplar) =>
			exemplar.traceId === "" ? $.model : $.emit(ViewTileEvents.OpenedTrace(exemplar)),
	},
	view: (h, model) => {
		const props = h.props
		const widget = props.widget
		const domId = domIdOf(props)
		const renderWidget = props.isExpanded === true ? { ...widget, id: domId } : widget
		const sparkSource = widget.display.sparkline?.dataSource
		const sparkline =
			props.sparkGate === null || sparkSource === undefined
				? null
				: dataStateOf(
						slotsOf(props.sparkGate, model.answered.spark, h.queries.spark),
						{ ...widget, dataSource: sparkSource },
						props.sparkGate,
					)
		return widgetTile(
			h,
			{
				h,
				state: dataStateOf(
					slotsOf(props.gate, model.answered.data, h.queries.data),
					widget,
					props.gate,
				),
				isEdit: props.isEdit,
				menu: WidgetMenu(h, props),
				isMenuOpen: model.isMenuOpen,
				hasGrip: props.isExpanded !== true,
				isRefreshing: AsyncResult.isSuccess(h.queries.data) && h.queries.data.waiting,
				isLinkedCursor: !props.isEdit && props.isExpanded !== true,
				configure: props.isEdit ? ViewTileMessage.PickedAction({ value: "edit" }) : null,
				chart: model.chart,
				themeColors: props.themeColors,
				chartRuntime: props.chartRuntime,
				nowMs: props.nowMs,
				timeZone: props.timeZone,
				readWindow: readWindowOf(props.gate, model.answered.data),
				tableSort: model.tableSort,
				onChart: (message): Msg => ViewTileMessage.GotChartMessage({ message }),
				onSort: (field, isText): Msg => ViewTileMessage.ClickedSortColumn({ field, isText }),
				sparkline,
				reloadPage: ViewTileMessage.ClickedReloadPage(),
				retry: ViewTileMessage.ClickedRetry(),
				narrowRange: props.gate?._tag === "Range" ? ViewTileMessage.ClickedNarrowRange() : null,
				variables: props.variables,
				sparklineChart: model.sparklineChart,
				onSparklineChart: (message): Msg => ViewTileMessage.GotSparklineChartMessage({ message }),
				overlays: !readsOverlays({ props, model })
					? undefined
					: {
							deploys: shownDeploysOf({ props, model }, h.queries.deploys),
							commits: Rec.fromEntries(
								Arr.map(h.queries.commits, (entry) => [
									entry.args.sha,
									commitDataOf(entry.result),
								]),
							),
							exemplars: overlayRowsOf(
								h.queries.exemplars,
								model.answered.exemplars,
								overlayRequestOf({ props, model }),
								(request) =>
									exemplarIdentityOf(props.widget, categoryOf(props.widget), request),
							),
							onExemplar: (exemplar): Msg => ViewTileMessage.ClickedExemplar(exemplar),
						},
				errorDetails: (message) =>
					ErrorDetails(h, {
						id: `dashboard-error-details-${domId}`,
						message,
						open: model.isDetailsOpen,
						onOpenChange: (open) => ViewTileMessage.ChangedDetailsOpen({ open }),
					}),
			},
			renderWidget,
		)
	},
})
