// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What each tile asks for: the board's window on the clock, the variables, and the tile's own
 * width and narrowing. Pure, so the page plans in its view and each tile reads its own request.
 */
import type { DashboardDocument, TimeRange } from "@maple/domain/http"
import { resolveTimeRangeWindow } from "@maple/query-client"
import { DEFAULT_WIDGET_WIDTH_PX, maxDataPointsForWidth, toPanelType } from "../model/kit/chart-registry"
import { type OptionsSlots, planVariablesOf } from "../model/kit/variables"
import { planWidget, type WidgetGate } from "../model/kit/widget-data"
import { timeRangeFromSearch, variableValuesFromSearch } from "../../../route/dashboard-controls"
import type { TilePlan, TileSlot, ViewModel, ViewProps } from "./def"
import { Option } from "effect"

type Widget = DashboardDocument["widgets"][number]

/** A viewer's own pick from the URL; an edit session works on the board's saved range instead. */
export const viewerTimeRangeOf = (props: ViewProps, isEditing: boolean): TimeRange | null =>
	isEditing ? null : (timeRangeFromSearch(props.search) ?? null)

/** The range the board shows: this viewer's pick, else the board's saved range. */
export const timeRangeOf = (
	props: ViewProps,
	document: DashboardDocument | null,
	isEditing: boolean,
): TimeRange | null => viewerTimeRangeOf(props, isEditing) ?? document?.timeRange ?? null

export const isSameTimeRange = (a: TimeRange | null, b: TimeRange | null): boolean =>
	a === null || b === null
		? a === b
		: a.type === "relative"
			? b.type === "relative" && a.value === b.value
			: b.type === "absolute" && a.startTime === b.startTime && a.endTime === b.endTime

/** Snapped to the cache grid except after an explicit Reload, which wants "now". */
export const clockOf = (model: ViewModel) =>
	model.nowMs === null ? null : { nowMs: model.nowMs, snap: model.clockRead !== "Reload" }

type Window = Readonly<{ startTime: string; endTime: string }>

/** The board's window on the current clock; a bad preset falls back to 1h. */
export const windowOf = (model: ViewModel, timeRange: TimeRange | null, timeZone: string): Window | null => {
	const clock = clockOf(model)
	if (timeRange === null || clock === null) return null
	const options = { ...clock, timeZone }
	return (
		resolveTimeRangeWindow(timeRange, options) ??
		resolveTimeRangeWindow({ type: "relative", value: "1h" }, options)
	)
}

/** Everything a tile plan reads besides the tile itself. */
export type PlanContext = Readonly<{
	orgId: string
	window: Window | null
	clock: ReturnType<typeof clockOf>
	variables: ReturnType<typeof planVariablesOf>
}>

export const planContextOf = (
	props: ViewProps,
	model: ViewModel,
	document: DashboardDocument,
	timeRange: TimeRange | null,
	optionSlots: OptionsSlots,
): PlanContext => {
	const window = windowOf(model, timeRange, props.context.timeZone)
	return {
		orgId: props.context.orgId,
		window,
		clock: clockOf(model),
		variables: planVariablesOf(
			props.context.orgId,
			document.variables ?? [],
			variableValuesFromSearch(props.search),
			optionSlots,
			window,
		),
	}
}

const UNREVEALED: TileSlot = { isRevealed: false, widthPx: null }

export const slotOf = (model: ViewModel, widgetId: string): TileSlot => model.tiles[widgetId] ?? UNREVEALED

/** A revealed tile's request (or why it asks for none); `null` until it is revealed. */
export const gateOf = (ctx: PlanContext, slot: TileSlot, widget: Widget): WidgetGate | null =>
	!slot.isRevealed
		? null
		: planWidget({
				orgId: ctx.orgId,
				dataSource: widget.dataSource,
				window: ctx.window,
				...Option.match(Option.fromUndefinedOr(widget.timeRange), {
					onNone: () => undefined,
					onSome: (timeRange) => ({ widgetTimeRange: timeRange }),
				}),
				...(ctx.clock === null ? undefined : { clock: ctx.clock }),
				maxDataPoints: maxDataPointsForWidth(
					slot.widthPx ?? DEFAULT_WIDGET_WIDTH_PX,
					toPanelType(widget.visualization, widget.display.chartId),
				),
				variables: ctx.variables,
				isNarrowed: slot.isNarrowed === true,
			})

/** A stat's sparkline series, at the series' own default resolution, planned beside the stat. */
export const sparkGateOf = (ctx: PlanContext, slot: TileSlot, widget: Widget): WidgetGate | null => {
	const sparkline = widget.display.sparkline
	if (
		!slot.isRevealed ||
		widget.visualization !== "stat" ||
		sparkline?.enabled !== true ||
		sparkline.dataSource === undefined
	)
		return null
	return planWidget({
		orgId: ctx.orgId,
		dataSource: sparkline.dataSource,
		window: ctx.window,
		...Option.match(Option.fromUndefinedOr(widget.timeRange), {
			onNone: () => undefined,
			onSome: (timeRange) => ({ widgetTimeRange: timeRange }),
		}),
		...(ctx.clock === null ? undefined : { clock: ctx.clock }),
		variables: ctx.variables,
	})
}

/**
 * What a tile reads now: the plan it held when it left the viewport, else its gates against the
 * current clock, tagged with the Reload generation so an explicit Reload reads a same-key window again.
 */
export const tilePlanOf = (ctx: PlanContext, model: ViewModel, slot: TileSlot, widget: Widget): TilePlan =>
	slot.held ?? {
		gate: gateOf(ctx, slot, widget),
		sparkGate: sparkGateOf(ctx, slot, widget),
		generation: model.reloadGeneration,
	}
