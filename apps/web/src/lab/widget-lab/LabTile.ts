// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One widget-lab cell (Effect UI): the dashboard's `widgetTile` over the cell's fixture state, with
 * its own chart, sort, menu and "Details" state, as a board's tile keeps them.
 */
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Menu, type MenuEvents } from "@maple/views/kit/Menu"
import { type MenuEntry, MenuView } from "@maple/views/kit/MenuView"
import { Schema } from "effect"
import { ErrorDetails } from "../../native/pages/dashboards/kit/ErrorDetails"
import { TableSort, widgetTile } from "../../native/pages/dashboards/kit/tiles"
import type { Cell } from "./catalog"

export const LabTileProps = Schema.Struct({
	cellId: Schema.String,
	isEdit: Schema.Boolean,
	themeColors: Schema.NullOr(ThemeColors),
	chartRuntime: ChartRuntime,
	nowMs: Schema.Number,
	timeZone: Schema.String,
})

export const LabTileMessage = UiSchema.TaggedEnum({
	GotChartMessage: { message: Chart.Message },
	GotSparklineChartMessage: { message: Chart.Message },
	ClickedSortColumn: { field: Schema.String, isText: Schema.Boolean },
	ChangedDetailsOpen: { open: Schema.Boolean },
	ChangedMenuOpen: { open: Schema.Boolean },
	/** A menu pick or Configure: the lab has nothing to do. */
	PickedAction: {},
})
type Msg = typeof LabTileMessage.Type

const LabTileModel = Schema.Struct({
	chart: Chart.Model,
	sparklineChart: Chart.Model,
	tableSort: TableSort,
	isDetailsOpen: Schema.Boolean,
	isMenuOpen: Schema.Boolean,
})

/** Edit mode: Edit, Clone and Delete, as the card menu resolves them. */
const ENTRIES: ReadonlyArray<MenuEntry<Msg>> = [
	{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon" },
	{ _tag: "Item", value: "clone", label: "Clone", icon: "CopyIcon" },
	{ _tag: "Separator" },
	{ _tag: "Item", value: "delete", label: "Delete", icon: "TrashIcon", variant: "destructive" },
]

const menuEventOf = (event: MenuEvents): Msg | undefined =>
	event._tag === "SelectedItem"
		? LabTileMessage.PickedAction()
		: event._tag === "ChangedOpen"
			? LabTileMessage.ChangedMenuOpen({ open: event.open })
			: undefined

/** A header click: a new column sorts by its natural direction, the same one flips then clears. */
const nextSort = (current: TableSort, field: string, isText: boolean): TableSort =>
	current.key === field
		? current.dir === "asc"
			? { key: null, dir: current.dir }
			: { key: field, dir: "asc" }
		: { key: field, dir: isText ? "asc" : "desc" }

export const makeLabTile = (cellOf: (id: string) => Cell) =>
	Html.component({
		name: "WidgetLabTile",
		props: LabTileProps,
		model: LabTileModel,
		message: LabTileMessage,
	}).make({
		init: ($) =>
			$.set({
				chart: Chart.init(),
				sparklineChart: Chart.init(),
				tableSort: { key: null, dir: "desc" },
				isDetailsOpen: false,
				isMenuOpen: false,
			}),
		update: {
			GotChartMessage: ($, { message }) =>
				$.evolve({ chart: Chart.update($.model.chart, message).model }),
			GotSparklineChartMessage: ($, { message }) =>
				$.evolve({ sparklineChart: Chart.update($.model.sparklineChart, message).model }),
			ClickedSortColumn: ($, { field, isText }) =>
				$.evolve({ tableSort: nextSort($.model.tableSort, field, isText) }),
			ChangedDetailsOpen: ($, { open }) => $.evolve({ isDetailsOpen: open }),
			ChangedMenuOpen: ($, { open }) => $.evolve({ isMenuOpen: open }),
			PickedAction: ($) => $.model,
		},
		view: (h, model) => {
			const props = h.props
			const cell = cellOf(props.cellId)
			const menu = !props.isEdit
				? null
				: Menu(h, {
						key: `lab-menu-${cell.id}`,
						props: { id: `widget-lab-menu-${cell.id}`, align: "end", reportsOpen: true },
						onEmit: menuEventOf,
						view: (state) =>
							MenuView(h, state, {
								entries: ENTRIES,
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
			return widgetTile(
				h,
				{
					h,
					state: cell.state,
					isEdit: props.isEdit,
					menu,
					isMenuOpen: model.isMenuOpen,
					hasGrip: true,
					configure: props.isEdit ? LabTileMessage.PickedAction() : null,
					chart: model.chart,
					themeColors: props.themeColors,
					chartRuntime: props.chartRuntime,
					nowMs: props.nowMs,
					timeZone: props.timeZone,
					tableSort: model.tableSort,
					onChart: (message): Msg => LabTileMessage.GotChartMessage({ message }),
					onSort: (field, isText): Msg => LabTileMessage.ClickedSortColumn({ field, isText }),
					sparkline: cell.sparkline,
					sparklineChart: model.sparklineChart,
					onSparklineChart: (message): Msg => LabTileMessage.GotSparklineChartMessage({ message }),
					errorDetails: (message) =>
						ErrorDetails(h, {
							id: `widget-lab-details-${cell.id}`,
							message,
							open: model.isDetailsOpen,
							onOpenChange: (open) => LabTileMessage.ChangedDetailsOpen({ open }),
						}),
				},
				cell.widget,
			)
		},
	})
