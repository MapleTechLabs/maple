// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The measured canvas: the root grid, then each group's active tab, each cell holding its tile. */
import type { DashboardDocument } from "@maple/domain/http"
import type { Layout } from "@maple/grid-engine"
import type { HandleEvent } from "./grid-dom"
import type { GridGesture, KeyboardMove } from "./layout"
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { LINKED_CURSOR_STYLE, LINKED_ZOOM_CLASS, MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"
import { styleText } from "@maple/views/kit/style-text"
import { WidgetGrid } from "./WidgetGrid"
import { type CanvasGrid, canvasGridFor, rootWidgetsOf } from "./grid"
import { MeasureViewGrid, ViewMessage, WatchViewTile } from "./messages"

type H = Html.H<ViewMessage>
type Widget = DashboardDocument["widgets"][number]

export type CanvasContext<R = never> = Readonly<{
	document: DashboardDocument
	gridWidth: number
	timeZone: string
	isEditing: boolean
	/** The tile drawn in a cell. */
	tile: (widget: Widget) => View.Content<ViewMessage, R>
	/** What a grid draws now (a gesture's preview, a dropped layout), else its stored layout. */
	shownLayout: (grid: CanvasGrid) => Layout
	gridAnnouncement: string
	gesture: GridGesture | null
	keyboardMove: KeyboardMove | null
	/** The groups below the root grid, drawn by the sections view. */
	sections: (gridOf: (key: string) => CanvasGrid | null) => ReadonlyArray<View.Content<ViewMessage, R>>
}>

const handleMessageOf = (event: HandleEvent): ViewMessage => {
	switch (event._tag) {
		case "PressedGrip":
			return ViewMessage.PressedGrip(event)
		case "PressedResizeHandle":
			return ViewMessage.PressedResizeHandle(event)
		case "PressedGripKey":
			return ViewMessage.PressedGripKey(event)
		case "BlurredGrip":
			return ViewMessage.BlurredGrip(event)
	}
}

export const DashboardGrid = <R>(h: H, ctx: CanvasContext<R>, grid: CanvasGrid) =>
	WidgetGrid<ViewMessage, R, Widget>(
		h,
		{
			...ctx,
			shown: ctx.shownLayout(grid),
			onHandle: handleMessageOf,
			tile: (widget) =>
				h.div
					.class("h-full w-full")
					.onMount(
						WatchViewTile().pipe(
							Mount.map((sight) =>
								sight._tag === "Width"
									? ViewMessage.MeasuredTile({
											widgetId: widget.id,
											widthPx: sight.widthPx,
										})
									: sight._tag === "Hidden"
										? ViewMessage.HidTile({ widgetId: widget.id })
										: ViewMessage.RevealedTile({ widgetId: widget.id }),
							),
						),
					)
					.children(ctx.tile(widget)),
		},
		grid,
	)

/** The measured canvas; grids draw once the width is known, so nothing paints on the wrong tier. */
export const DashboardCanvas = <R>(h: H, ctx: CanvasContext<R>) => {
	const gridOf = (key?: string) => canvasGridFor(ctx.document, ctx.gridWidth, key)
	const grid = gridOf()
	const isLocked = grid !== null && !grid.tier.canonical
	const isEditableCanvas = ctx.isEditing && grid !== null && !isLocked
	const content = [
		ctx.isEditing &&
			(grid === null || isLocked) &&
			h.p
				.class("mb-3 text-xs text-muted-foreground")
				.children("Showing a layout adapted to this width. Widen the window to rearrange widgets."),
		grid !== null && rootWidgetsOf(ctx.document).length > 0 && DashboardGrid(h, ctx, grid),
		...(grid === null ? [] : ctx.sections(gridOf)),
	]
	return h.div
		.class(cn("group/canvas", (grid === null || isLocked) && "is-layout-locked"))
		.onMount(MeasureViewGrid().pipe(Mount.map((width) => ViewMessage.MeasuredGrid({ width }))))
		.children(
			ctx.isEditing
				? isEditableCanvas
					? h.div.class("relative py-1.5").children(
							// Decorative edit frame bleeds into the page gutter without changing the grid's width.
							h.div.attrs({
								"aria-hidden": "true",
								class: "pointer-events-none absolute -inset-x-2 inset-y-0 rounded-md border border-dashed border-border-subtle bg-surface-faint",
							}),
							h.div.class("relative").children(...content),
						)
					: content
				: h.div
						.attrs({
							class: LINKED_ZOOM_CLASS,
							style: styleText(LINKED_CURSOR_STYLE),
						})
						.onMount(
							MountLinkedZoom({ timeZone: ctx.timeZone }).pipe(
								Mount.map((message) => ViewMessage.GotLinkedCursor({ message })),
							),
						)
						.children(...content),
		)
}
