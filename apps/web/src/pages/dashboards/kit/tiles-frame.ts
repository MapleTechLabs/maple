// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { FrameOptions } from "./tile-shell"
import type { TileContext, TileWidget } from "./tiles"
import { interpolateDisplayText } from "@maple/query-client"
import { String as Str, Option } from "effect"
import { widgetTimeRangeLabel } from "./time-range-label"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"

type Widget = TileWidget

/** The stored title (or the fallback) with dashboard variables filled in. */
export const titleOf = <M>(ctx: TileContext<M>, title: string | undefined, fallback: string): string => {
	const text = title !== undefined && title !== "" ? title : fallback
	return ctx.variables === undefined ? text : interpolateDisplayText(text, ctx.variables)
}

/** A tile pinned to its own window labels it in the header. */
export const timeRangeLabelOf = <M>(ctx: TileContext<M>, widget: Widget): string | undefined =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(widget.timeRange), (timeRange) =>
			widgetTimeRangeLabel(timeRange, ctx.timeZone, ctx.nowMs ?? 0),
		),
	)

/** The widget's description with dashboard variables filled in, or `undefined` when blank. */
export const descriptionOf = <M>(
	ctx: TileContext<M>,
	description: string | undefined,
): string | undefined => {
	const trimmed = Str.trim(description ?? "")
	if (trimmed === "") return undefined
	return ctx.variables === undefined ? trimmed : interpolateDisplayText(trimmed, ctx.variables)
}

/** The frame options every tile passes: title, mode, menu, data state and the error CTAs. */
export const frame = <M>(
	ctx: TileContext<M>,
	widget: Widget,
	overrides: Partial<FrameOptions<M>>,
): FrameOptions<M> => ({
	widgetId: widget.id,
	title: titleOf(ctx, widget.display.title, "Untitled"),
	description: descriptionOf(ctx, widget.display.description),
	isRefreshing: ctx.isRefreshing,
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
