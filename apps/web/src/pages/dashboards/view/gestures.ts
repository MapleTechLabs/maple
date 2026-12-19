/**
 * Drag, resize and keyboard rearranging, and the single layout commit on drop, as pure steps over
 * the grid state (`lib/grid-engine` does the layout). See `docs/dashboard-grid.md`.
 */
import { containerKeyOf, type DashboardDocument, ROOT_CONTAINER_KEY } from "@maple/domain/http"
import {
	cellAt,
	changedItems,
	clampSize,
	type GridItem,
	itemRect,
	type Layout,
	moveItem,
	normalizeLayout,
	nudgeItem,
	resizeItem,
	sameLayout,
	sizeAt,
} from "@maple/grid-engine"
import { groupWidgetsByContainer } from "@maple/widgets/dashboard"
import { Number as Num, Array as Arr, Option } from "effect"
import { withLayouts } from "../model/kit/layout"
import { type CanvasGrid, canvasGridFor } from "./grid"
import type { GridGesture, KeyboardMove, LayoutChange, LayoutWrite } from "./layout"

/** The grid state the page keeps. */
export type GridState = Readonly<{
	gesture: GridGesture | null
	keyboardMove: KeyboardMove | null
	gridAnnouncement: string
	layoutWrite: LayoutWrite | null
	nextLayoutGeneration: number
}>

/** What a step reads: the board, the measured width, and whether editing is on. */
export type GridFrame = Readonly<{
	document: DashboardDocument | null
	gridWidth: number
	isEditing: boolean
}>

/** A step's next state, and the layout write it sends. */
export type GridStep = Readonly<{
	state: GridState
	write: Readonly<{ generation: number; changes: ReadonlyArray<LayoutChange> }> | null
}>

const stay = (state: GridState): GridStep => ({ state, write: null })

/** The grid a widget draws in: its own container, or the root when that one is gone. */
export const gridOfWidget = (frame: GridFrame, widgetId: string): CanvasGrid | null => {
	const document = frame.document
	if (document === null) return null
	return Option.match(
		Arr.findFirst(document.widgets, (candidate) => candidate.id === widgetId),
		{
			onNone: () => null,
			onSome: (widget) => {
				const key = containerKeyOf(widget)
				const drawn = groupWidgetsByContainer(document).has(key) ? key : ROOT_CONTAINER_KEY
				return canvasGridFor(document, frame.gridWidth, drawn)
			},
		},
	)
}

/** The grid a move began on is still the editable one: same container, columns and canonical tier. */
export const isGestureGrid = (
	grid: CanvasGrid | null,
	began: Readonly<{ cols: number; key: string }>,
): grid is CanvasGrid =>
	grid !== null && grid.tier.canonical && grid.geometry.cols === began.cols && grid.key === began.key

const holds = (grid: CanvasGrid, widgetId: string) =>
	Arr.some(grid.widgets, (widget) => widget.id === widgetId)

const pendingWrite = (state: GridState, grid: CanvasGrid) =>
	state.layoutWrite?.key === grid.key && state.layoutWrite._tag !== "Failed" ? state.layoutWrite : null

// Pickup already included the previous drop. Apply it to the latest widgets before
// comparing positions, or an unechoed drop looks like a collaborator moving a tile.
const layoutWithPending = (grid: CanvasGrid, pending: LayoutWrite | null): Layout =>
	pending === null || sameLayout(grid.layout, pending.layout)
		? grid.layout
		: applyBoxes(
				// Changes are relative to the stored boxes. Compacting first can move
				// an unchanged floating tile into the space the drop should occupy.
				grid.stored,
				grid.geometry.cols,
				new Map(Arr.map(pending.changes, (item) => [item.i, item] as const)),
			)

/** What the grid draws now: a live gesture's preview, a just-dropped layout, or the stored one. */
export const shownLayoutOf = (state: GridState, grid: CanvasGrid): Layout => {
	// Previews and pending writes use canonical coordinates, even after the canvas narrows.
	if (!grid.tier.canonical) return grid.layout
	const current = layoutWithPending(grid, pendingWrite(state, grid))
	const active = state.gesture?.isStarted ? state.gesture : state.keyboardMove
	return active !== null && holds(grid, active.widgetId)
		? rebaseDrop(current, grid.geometry.cols, active.widgetId, active.origin, active.preview)
		: current
}

const send = (
	state: GridState,
	key: string,
	layout: Layout,
	changes: ReadonlyArray<LayoutChange>,
): GridStep => {
	const generation = state.nextLayoutGeneration
	return {
		state: {
			...state,
			nextLayoutGeneration: Num.increment(generation),
			layoutWrite: { _tag: "Saving", generation, key, layout, changes },
		},
		write: { generation, changes },
	}
}

/** A changed layout is one write of the tiles that moved; the grid keeps drawing it. */
const commitLayout = (
	state: GridState,
	frame: GridFrame,
	widgetId: string,
	origin: Layout,
	preview: Layout,
): GridStep => {
	const grid = gridOfWidget(frame, widgetId)
	if (grid === null || sameLayout(preview, origin)) return stay(state)
	// Until the store echoes a write, dropping one of its tiles back must undo that write too.
	const pending = pendingWrite(state, grid)
	// A board update can land during a move. Keep its untouched tiles, including additions and removals.
	const final = rebaseDrop(layoutWithPending(grid, pending), grid.geometry.cols, widgetId, origin, preview)
	const movedIds = new Set(Arr.map(changedItems(grid.stored, final), ({ i }) => i))
	const changes = Arr.map(
		Arr.filter(
			final,
			({ i }) => movedIds.has(i) || Arr.some(pending?.changes ?? [], (change) => change.i === i),
		),
		({ i, x, y, w, h }) => ({ i, x, y, w, h }),
	)
	if (changes.length > 0) return send(state, grid.key, final, changes)
	const generation = state.nextLayoutGeneration
	return stay({
		...state,
		nextLayoutGeneration: Num.increment(generation),
		layoutWrite: { _tag: "Saved", generation, key: grid.key, layout: final, changes },
	})
}

const rebaseDrop = (
	current: Layout,
	cols: number,
	widgetId: string,
	origin: Layout,
	preview: Layout,
): Layout => {
	if (sameLayout(origin, current)) return preview
	const byId = new Map<string, LayoutChange>()
	// A neighbor displaced by the old preview may have moved clear since pickup.
	// Keep its live position and let normalization resolve any remaining overlap.
	const updated = new Set(Arr.map(changedItems(origin, current), (item) => item.i))
	for (const item of changedItems(origin, preview)) {
		if (item.i === widgetId || !updated.has(item.i)) byId.set(item.i, item)
	}
	return applyBoxes(current, cols, byId)
}

const applyBoxes = (layout: Layout, cols: number, byId: ReadonlyMap<string, LayoutChange>): Layout => {
	const merged = Arr.map(layout, (item) => {
		const box = byId.get(item.i)
		return box === undefined ? item : { ...item, ...box }
	})
	return normalizeLayout(merged, cols, "vertical")
}

/** A drop's write settled: a failure draws the stored layout again. `null`: a later drop superseded it. */
export const settleLayoutWrite = (
	state: GridState,
	generation: number,
	isSaved: boolean,
	document: DashboardDocument | null,
): GridState | null => {
	if (generation !== Num.decrement(state.nextLayoutGeneration)) return null
	const write = state.layoutWrite
	if (write === null || write._tag !== "Saving" || write.generation !== generation) return state
	if (!isSaved) return { ...state, layoutWrite: { ...write, _tag: "Failed" } }
	const isEchoed = document !== null && withLayouts(document, write.changes, document.updatedAt) === null
	return { ...state, layoutWrite: isEchoed ? null : { ...write, _tag: "Saved" } }
}

/** Retry sends the failed drop again, and the grid draws it while it saves. */
export const retryLayoutWrite = (state: GridState): GridStep =>
	state.layoutWrite !== null && state.layoutWrite._tag === "Failed"
		? send(state, state.layoutWrite.key, state.layoutWrite.layout, state.layoutWrite.changes)
		: stay(state)

/**
 * A new document clears a settled drop. A drop still saving is kept even when the document holds it:
 * the store applies a write optimistically, so that echo comes before the answer, and Retry needs it.
 */
export const receiveLayoutWrite = (write: LayoutWrite | null): LayoutWrite | null =>
	write === null || write._tag === "Saved" ? null : write

/** Pointer travel before a press on a handle becomes a drag, matching the old grid. */
const DRAG_THRESHOLD_PX = 3

export const press = (
	state: GridState,
	frame: GridFrame,
	kind: GridGesture["kind"],
	pressed: Readonly<{ widgetId: string; clientX: number; clientY: number }>,
): GridState => {
	const grid = gridOfWidget(frame, pressed.widgetId)
	// A press that never started (a tap whose release beat the window listeners) is replaced, never resumed.
	const isDragging = state.gesture !== null && state.gesture.isStarted
	if (grid === null || isDragging || state.keyboardMove !== null) return state
	if (!frame.isEditing || !grid.tier.canonical) return state
	const origin = shownLayoutOf(state, grid)
	return Option.match(
		Arr.findFirst(origin, (candidate) => candidate.i === pressed.widgetId),
		{
			onNone: () => state,
			onSome: (item) => ({
				...state,
				gesture: {
					kind,
					widgetId: pressed.widgetId,
					startX: pressed.clientX,
					startY: pressed.clientY,
					dx: 0,
					dy: 0,
					isStarted: false,
					cols: grid.geometry.cols,
					key: grid.key,
					gridOrigin: null,
					rect: itemRect(grid.geometry, item),
					origin,
					preview: origin,
				},
			}),
		},
	)
}

type PointerFrame = Readonly<{ clientX: number; clientY: number; gridLeft: number; gridTop: number }>

/** The lifted tile follows the pointer, auto-scroll folded in; the layout changes only with the cell. */
export const move = (state: GridState, frame: GridFrame, pointer: PointerFrame): GridState => {
	const gesture = state.gesture
	if (gesture === null) return state
	const grid = gridOfWidget(frame, gesture.widgetId)
	if (!isGestureGrid(grid, gesture)) return { ...state, gesture: null }
	const gridOrigin = gesture.gridOrigin ?? { left: pointer.gridLeft, top: pointer.gridTop }
	const dx = Num.sum(
		Num.subtract(pointer.clientX, gesture.startX),
		Num.subtract(gridOrigin.left, pointer.gridLeft),
	)
	const dy = Num.sum(
		Num.subtract(pointer.clientY, gesture.startY),
		Num.subtract(gridOrigin.top, pointer.gridTop),
	)
	const travelled = Math.hypot(
		Num.subtract(pointer.clientX, gesture.startX),
		Num.subtract(pointer.clientY, gesture.startY),
	)
	const isStarted = gesture.isStarted || travelled >= DRAG_THRESHOLD_PX
	if (!isStarted) return { ...state, gesture: { ...gesture, gridOrigin } }
	const found = Arr.findFirst(gesture.preview, (candidate) => candidate.i === gesture.widgetId)
	if (Option.isNone(found)) return state
	const item = found.value
	const next =
		gesture.kind === "drag"
			? (() => {
					const cell = cellAt(
						grid.geometry,
						item,
						Num.sum(gesture.rect.left, dx),
						Num.sum(gesture.rect.top, dy),
					)
					return cell.x !== item.x || cell.y !== item.y
						? moveItem(gesture.preview, gesture.widgetId, cell.x, cell.y)
						: gesture.preview
				})()
			: (() => {
					const size = sizeAt(
						grid.geometry,
						item,
						Num.ReducerMax.combine(0, Num.sum(gesture.rect.width, dx)),
						Num.ReducerMax.combine(0, Num.sum(gesture.rect.height, dy)),
					)
					return size.w !== item.w || size.h !== item.h
						? resizeItem(gesture.preview, gesture.widgetId, size.w, size.h)
						: gesture.preview
				})()
	const preview = sameLayout(next, gesture.preview) ? gesture.preview : next
	return { ...state, gesture: { ...gesture, gridOrigin, dx, dy, isStarted, preview } }
}

export const release = (state: GridState, frame: GridFrame, isCommit: boolean): GridStep => {
	const gesture = state.gesture
	if (gesture === null) return stay(state)
	const ended = { ...state, gesture: null }
	const isSameGrid = isGestureGrid(gridOfWidget(frame, gesture.widgetId), gesture)
	return gesture.isStarted && isCommit && frame.isEditing && isSameGrid
		? commitLayout(ended, frame, gesture.widgetId, gesture.origin, gesture.preview)
		: stay(ended)
}

const describePosition = (item: GridItem): string =>
	`column ${Num.increment(item.x)}, row ${Num.increment(item.y)}, ${item.w} wide by ${item.h} tall`

const ARROWS = new Map<string, readonly [-1 | 0 | 1, -1 | 0 | 1]>([
	["ArrowLeft", [-1, 0]],
	["ArrowRight", [1, 0]],
	["ArrowUp", [0, -1]],
	["ArrowDown", [0, 1]],
])

/** One cell wider or narrower, taller or shorter, within the item's limits. */
const growItem = (layout: Layout, id: string, [dw, dh]: readonly [number, number], cols: number): Layout =>
	Option.match(
		Arr.findFirst(layout, (candidate) => candidate.i === id),
		{
			onNone: () => layout,
			onSome: (item) => {
				const size = clampSize(item, Num.sum(item.w, dw), Num.sum(item.h, dh), cols)
				return resizeItem(layout, id, size.w, size.h)
			},
		},
	)

/** A drop commits and announces where; a cancel puts the tile back. */
export const endKeyboardMove = (state: GridState, frame: GridFrame, isCommit: boolean): GridStep => {
	const move = state.keyboardMove
	if (move === null) return stay(state)
	const grid = gridOfWidget(frame, move.widgetId)
	const ended = { ...state, keyboardMove: null }
	const dropped = isCommit && frame.isEditing && isGestureGrid(grid, move)
	const step = dropped ? commitLayout(ended, frame, move.widgetId, move.origin, move.preview) : stay(ended)
	// A live update can change both the rebased drop and where the tile returns on cancel.
	const final = grid === null ? [] : shownLayoutOf(step.state, grid)
	const position = Option.match(
		Arr.findFirst(final, (candidate) => candidate.i === move.widgetId),
		{ onNone: () => "its position", onSome: describePosition },
	)
	const gridAnnouncement = dropped
		? `${move.label} dropped at ${position}.`
		: `Move cancelled. ${move.label} is back at ${position}.`
	return { ...step, state: { ...step.state, gridAnnouncement } }
}

type GripKey = Readonly<{ widgetId: string; label: string; key: string; isShift: boolean }>

const pickUp = (state: GridState, frame: GridFrame, key: GripKey): GridState => {
	const grid = gridOfWidget(frame, key.widgetId)
	if (grid === null || state.gesture?.isStarted || !frame.isEditing || !grid.tier.canonical) return state
	const origin = shownLayoutOf(state, grid)
	const label = key.label === "" ? "Widget" : key.label
	return Option.match(
		Arr.findFirst(origin, (candidate) => candidate.i === key.widgetId),
		{
			onNone: () => state,
			onSome: (item) => ({
				...state,
				gesture: null,
				keyboardMove: {
					widgetId: key.widgetId,
					label,
					cols: grid.geometry.cols,
					key: grid.key,
					origin,
					preview: origin,
				},
				gridAnnouncement: `Picked up ${label} at ${describePosition(item)}. Arrow keys move it, Shift and arrow keys resize it, Space drops it, Escape cancels.`,
			}),
		},
	)
}

/** Space or Enter picks up and drops, arrows move, Shift and arrows resize, Escape cancels. */
export const keyboardStep = (state: GridState, frame: GridFrame, key: GripKey): GridStep => {
	const move = state.keyboardMove
	const isPickKey = key.key === " " || key.key === "Enter"
	if (move === null) return stay(isPickKey ? pickUp(state, frame, key) : state)
	if (move.widgetId !== key.widgetId) return stay(state)
	if (isPickKey) return endKeyboardMove(state, frame, true)
	if (key.key === "Escape") return endKeyboardMove(state, frame, false)
	const direction = ARROWS.get(key.key)
	const grid = gridOfWidget(frame, move.widgetId)
	if (!isGestureGrid(grid, move)) return endKeyboardMove(state, frame, false)
	if (direction === undefined) return stay(state)
	const next = key.isShift
		? growItem(move.preview, move.widgetId, direction, grid.geometry.cols)
		: nudgeItem(move.preview, move.widgetId, direction[0], direction[1], grid.geometry.cols)
	if (sameLayout(next, move.preview)) return stay(state)
	const moved = { ...state, keyboardMove: { ...move, preview: next } }
	return stay({
		...moved,
		gridAnnouncement: Option.match(
			Arr.findFirst(shownLayoutOf(moved, grid), (candidate) => candidate.i === move.widgetId),
			{
				onNone: () => state.gridAnnouncement,
				onSome: (item) => `${move.label}: ${describePosition(item)}.`,
			},
		),
	})
}

/**
 * The grid was measured again, the document changed or edit mode ended: a move begun on another
 * column count or container would commit a projected layout, so it ends where it began.
 */
export const cancelStaleMoves = (state: GridState, frame: GridFrame): GridStep => {
	const { gesture, keyboardMove } = state
	if (
		gesture !== null &&
		(!frame.isEditing || !isGestureGrid(gridOfWidget(frame, gesture.widgetId), gesture))
	)
		return cancelStaleMoves({ ...state, gesture: null }, frame)
	if (
		keyboardMove !== null &&
		(!frame.isEditing || !isGestureGrid(gridOfWidget(frame, keyboardMove.widgetId), keyboardMove))
	)
		return endKeyboardMove(state, frame, false)
	return stay(state)
}
