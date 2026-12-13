// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Dashboard and Overview tiles share the same grid cells, drag handles and gesture feedback. */
import type { GridItem, Layout } from "@maple/grid-engine"
import { type HandleEvent, WatchGridHandles } from "./grid-dom"
import type { GridGesture, KeyboardMove } from "./layout"
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr, Option } from "effect"
import { GRID_ROW_HEIGHT } from "../kit/grid-breakpoints"
import { GRID_INSTRUCTIONS_ID } from "../kit/tile-shell"
import type { CanvasGrid } from "./grid"

type Identified = { readonly id: string }
type GridOptions<M, R, W extends Identified> = Readonly<{
	tile: (widget: W) => View.Content<M, R>
	onHandle: (event: HandleEvent) => M
	isEditing: boolean
	shown: Layout
	gesture: GridGesture | null
	keyboardMove: KeyboardMove | null
	gridAnnouncement: string
}>
const gridArea = (item: GridItem) => ({
	gridColumn: `${item.x + 1} / span ${item.w}`,
	gridRow: `${item.y + 1} / span ${item.h}`,
})

const ResizeHandle = <M>(h: Html.H<M>) =>
	h.div.attrs({
		"data-grid-resize-handle": "",
		"aria-hidden": "true",
		class: "absolute right-0 bottom-0 size-5 cursor-se-resize touch-none opacity-45 transition-opacity group-hover/cell:opacity-100 group-[.is-layout-locked]/canvas:hidden after:absolute after:right-1.5 after:bottom-1.5 after:size-2 after:rounded-br-2xs after:border-r-2 after:border-b-2 after:border-foreground-subtle",
	})

/** The tile in its cells and (editing) the resize corner. */
const GridCell = <M, R, W extends Identified>(
	h: Html.H<M>,
	ctx: GridOptions<M, R, W>,
	widget: W,
	item: GridItem,
	isEditable: boolean,
) => {
	const gesture = ctx.gesture
	const lifted =
		gesture !== null && gesture.isStarted && gesture.kind === "drag" && gesture.widgetId === widget.id
			? gesture
			: null
	return h.div
		.key(widget.id)
		.attrs({
			"data-grid-item": widget.id,
			"data-grid-box": `${item.x},${item.y},${item.w},${item.h}`,
			class: cn(
				"group/cell",
				lifted !== null && "z-20 rounded-md shadow-popup will-change-transform",
				ctx.keyboardMove?.widgetId === widget.id &&
					"z-10 rounded-md outline-2 outline-offset-2 outline-primary",
			),
			style: styleText(
				lifted === null
					? { position: "relative", minWidth: "0px", ...gridArea(item) }
					: {
							position: "absolute",
							left: px(lifted.rect.left),
							top: px(lifted.rect.top),
							width: px(lifted.rect.width),
							height: px(lifted.rect.height),
							transform: `translate3d(${lifted.dx}px, ${lifted.dy}px, 0)`,
						},
			),
		})
		.children(ctx.tile(widget), isEditable && ResizeHandle(h))
}

const px = (value: number) => `${value}px`

/** The placeholder under a dragged tile, and the dashed resize ghost with live dimensions. */
const GestureLayers = <M>(h: Html.H<M>, gesture: GridGesture | null, shown: Layout) => {
	if (gesture === null || !gesture.isStarted) return []
	if (gesture.kind === "resize") {
		const target = Option.getOrUndefined(
			Arr.findFirst(shown, (candidate) => candidate.i === gesture.widgetId),
		)
		return [
			h.div
				.attrs({
					"aria-hidden": "true",
					class: "pointer-events-none absolute z-20 rounded-md border-2 border-dashed border-primary-a4 bg-primary-a1",
					style: styleText({
						left: px(gesture.rect.left),
						top: px(gesture.rect.top),
						width: px(Math.max(0, gesture.rect.width + gesture.dx)),
						height: px(Math.max(0, gesture.rect.height + gesture.dy)),
					}),
				})
				.children(
					target !== undefined &&
						h.span
							.class(
								"absolute right-2 bottom-2 rounded-sm border border-primary-a3 bg-surface-float px-1.5 py-0.5 font-mono text-3xs font-medium text-primary backdrop-blur-sm",
							)
							.children(`${target.w} × ${target.h}`),
				),
		]
	}
	return Arr.flatMap(
		Arr.filter(shown, (candidate) => candidate.i === gesture.widgetId),
		(item: GridItem) => [
			h.div.attrs({
				"aria-hidden": "true",
				"data-grid-placeholder": "",
				class: "rounded-md border border-dashed border-primary-a4 bg-primary-a1",
				style: styleText(gridArea(item)),
			}),
		],
	)
}

export const WidgetGrid = <M, R, W extends Identified>(
	h: Html.H<M>,
	ctx: GridOptions<M, R, W>,
	grid: CanvasGrid<W>,
) => {
	const { tier } = grid
	const isEditable = ctx.isEditing && tier.canonical
	const shown = ctx.shown
	const byId = new Map(Arr.map(shown, (item) => [item.i, item]))
	return h.div
		.onMount(WatchGridHandles().pipe(Mount.map(ctx.onHandle)))
		.attrs({
			"data-dashboard-grid": "",
			"data-keyboard-moving": ctx.keyboardMove === null ? undefined : "",
			style: styleText({
				display: "grid",
				position: "relative",
				gridTemplateColumns: `repeat(${tier.cols}, minmax(0, 1fr))`,
				gridAutoRows: `${GRID_ROW_HEIGHT}px`,
				columnGap: `${tier.margin[0]}px`,
				rowGap: `${tier.margin[1]}px`,
				paddingBlock: `${grid.geometry.padding[1]}px`,
			}),
		})
		.children(
			...Arr.flatMap(grid.widgets, (widget) => {
				const item = byId.get(widget.id)
				return item === undefined ? [] : [GridCell(h, ctx, widget, item, isEditable)]
			}),
			...(isEditable ? GestureLayers(h, ctx.gesture, shown) : []),
			...(isEditable
				? [
						h.p
							.attrs({ id: GRID_INSTRUCTIONS_ID, hidden: "" })
							.children(
								"Press Space to pick up. Arrow keys move, Shift and arrow keys resize, Space drops, Escape cancels.",
							),
						h.output
							.attrs({ "aria-live": "polite", class: "sr-only" })
							.children(ctx.gridAnnouncement),
					]
				: []),
		)
}
