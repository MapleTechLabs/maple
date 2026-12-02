// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { FrameOptions } from "./tile-shell"
import type { TileContext, TileWidget } from "./tiles"
import { interpolateDisplayText } from "@maple/query-engine"
import { widgetTimeRangeLabel } from "../../../../page/dashboards/kit/time-range-label"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"

type Widget = TileWidget

/** The stored title (or the fallback) with dashboard variables filled in. */
export const titleOf = <M>(ctx: TileContext<M>, title: string | undefined, fallback: string): string => {
	const text = title !== undefined && title !== "" ? title : fallback
	return ctx.variables === undefined ? text : interpolateDisplayText(text, ctx.variables)
}

/** A tile pinned to its own window labels it in the header. */
export const timeRangeLabelOf = <M>(ctx: TileContext<M>, widget: Widget): string | undefined =>
	widget.timeRange === undefined
		? undefined
		: widgetTimeRangeLabel(widget.timeRange, ctx.timeZone, ctx.nowMs ?? 0)

/** The frame options every tile passes: title, mode, menu, data state and the error CTAs. */
export const frame = <M>(
	ctx: TileContext<M>,
	widget: Widget,
	overrides: Partial<FrameOptions<M>>,
): FrameOptions<M> => ({
	widgetId: widget.id,
	title: titleOf(ctx, widget.display.title, "Untitled"),
	isEdit: ctx.isEdit,
	hasGrip: ctx.hasGrip,
	menu: ctx.menu,
	isMenuOpen: ctx.isMenuOpen,
	timeRangeLabel: timeRangeLabelOf(ctx, widget),
	contentClassName: undefined,
	state: ctx.state,
	loadingSkeleton: ChartSkeleton(ctx.h, "line"),
	configure: ctx.configure,
	narrowRange: ctx.narrowRange,
	errorDetails: ctx.errorDetails,
	...overrides,
})
