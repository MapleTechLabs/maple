// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The measured canvas: the root grid, then each group's active tab, each cell holding its tile. */
import type { DashboardDocument } from "@maple/domain/http"
import type { GridItem, Layout } from "@maple/grid-engine"
import { Mount, type View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr } from "effect"
import { GRID_ROW_HEIGHT } from "../../../../page/dashboards/kit/grid-breakpoints"
import { GRID_INSTRUCTIONS_ID } from "../kit/tile-shell"
import { type CanvasGrid, canvasGridFor, rootWidgetsOf } from "./grid"
import { MeasureViewGrid, ViewMessage, WatchViewTile } from "./messages"

type H = Html.H<ViewMessage>
type Widget = DashboardDocument["widgets"][number]

export type CanvasContext<R = never> = Readonly<{
	document: DashboardDocument
	gridWidth: number
	isEditing: boolean
	/** The tile drawn in a cell. */
	tile: (widget: Widget) => View.Content<ViewMessage, R>
	/** What a grid draws now (a gesture's preview, a dropped layout), else its stored layout. */
	shownLayout: (grid: CanvasGrid) => Layout
	gridAnnouncement: string
	/** The groups below the root grid, drawn by the sections view. */
	sections: (gridOf: (key: string) => CanvasGrid | null) => ReadonlyArray<View.Content<ViewMessage, R>>
}>

const gridArea = (item: GridItem) => ({
	gridColumn: `${item.x + 1} / span ${item.w}`,
	gridRow: `${item.y + 1} / span ${item.h}`,
})

const ResizeHandle = (h: H) =>
	h.div.attrs({
		"data-grid-resize-handle": "",
		"aria-hidden": "true",
		class: "absolute right-0 bottom-0 size-5 cursor-se-resize touch-none opacity-0 transition-opacity group-hover/cell:opacity-100 group-[.is-layout-locked]/canvas:hidden after:absolute after:right-1 after:bottom-1 after:size-1.5 after:border-r-2 after:border-b-2 after:border-foreground-subtle",
	})

/** The tile in its cells and (editing) the resize corner. */
const GridCell = <R>(h: H, ctx: CanvasContext<R>, widget: Widget, item: GridItem, isEditable: boolean) =>
	h.div
		.key(widget.id)
		.attrs({
			"data-grid-item": widget.id,
			"data-grid-box": `${item.x},${item.y},${item.w},${item.h}`,
			class: cn("group/cell"),
			style: styleText({ position: "relative", minWidth: "0px", ...gridArea(item) }),
		})
		.children(
			h.div
				.class("h-full w-full")
				.onMount(
					WatchViewTile().pipe(
						Mount.map((sight) =>
							sight._tag === "Width"
								? ViewMessage.MeasuredTile({ widgetId: widget.id, widthPx: sight.widthPx })
								: ViewMessage.RevealedTile({ widgetId: widget.id }),
						),
					),
				)
				.children(ctx.tile(widget)),
			isEditable && ResizeHandle(h),
		)

export const DashboardGrid = <R>(h: H, ctx: CanvasContext<R>, grid: CanvasGrid) => {
	const { tier } = grid
	const isEditable = ctx.isEditing && tier.canonical
	const shown = ctx.shownLayout(grid)
	const byId = new Map(Arr.map(shown, (item) => [item.i, item]))
	return h.div
		.attrs({
			"data-dashboard-grid": "",
			style: styleText({
				display: "grid",
				position: "relative",
				gridTemplateColumns: `repeat(${tier.cols}, minmax(0, 1fr))`,
				gridAutoRows: `${GRID_ROW_HEIGHT}px`,
				columnGap: `${tier.margin[0]}px`,
				rowGap: `${tier.margin[1]}px`,
				paddingBlock: `${tier.margin[1]}px`,
			}),
		})
		.children(
			...Arr.flatMap(grid.widgets, (widget) => {
				const item = byId.get(widget.id)
				return item === undefined ? [] : [GridCell(h, ctx, widget, item, isEditable)]
			}),
			...(isEditable
				? [
						h.p
							.attrs({ id: GRID_INSTRUCTIONS_ID, hidden: "" })
							.children(
								"Press Space to pick up. Arrow keys move, Shift and arrow keys resize, Space drops, Escape cancels.",
							),
						h.output.attrs({ "aria-live": "polite", class: "sr-only" }).children(ctx.gridAnnouncement),
					]
				: []),
		)
}

/** The measured canvas; grids draw once the width is known, so nothing paints on the wrong tier. */
export const DashboardCanvas = <R>(h: H, ctx: CanvasContext<R>) => {
	const gridOf = (key?: string) => canvasGridFor(ctx.document, ctx.gridWidth, key)
	const grid = gridOf()
	const isLocked = grid !== null && !grid.tier.canonical
	return h.div
		.class(cn("group/canvas", (grid === null || isLocked) && "is-layout-locked"))
		.onMount(MeasureViewGrid().pipe(Mount.map((width) => ViewMessage.MeasuredGrid({ width }))))
		.children(
			ctx.isEditing &&
				(grid === null || isLocked) &&
				h.p
					.class("mb-3 text-xs text-muted-foreground")
					.children("Showing a layout adapted to this width. Widen the window to rearrange widgets."),
			grid !== null && rootWidgetsOf(ctx.document).length > 0 && DashboardGrid(h, ctx, grid),
			...(grid === null ? [] : ctx.sections(gridOf)),
		)
}
