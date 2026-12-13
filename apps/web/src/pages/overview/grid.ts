/** The personal grid has the same gestures as a custom dashboard. A drop only updates
 * the local draft. Done persists the whole layout in a single preference write. */
import { Array as Arr, Option, Schema } from "effect"
import { normalizeLayout, bottom, type Layout as GridLayout, type GridItem } from "@maple/grid-engine"
import { SectionId, type Layout, type EditAction, editSections } from "../../data/overview-layout"
import { CANONICAL_COLS, GRID_ROW_HEIGHT, tierForWidth } from "../dashboards/kit/grid-breakpoints"
import type { CanvasGrid } from "../dashboards/view/grid"
import {
	press,
	move,
	release,
	endKeyboardMove,
	keyboardStep,
	shownLayoutOf,
	type GridState,
	type GridStep,
} from "../dashboards/view/gestures"
import type { GridInput } from "../dashboards/view/grid-dom"
import { idleGrid, type Home, type HomeModel } from "./home"

type Widget = { readonly id: SectionId }
const isId = Schema.is(SectionId)
const byPosition = (a: GridItem, b: GridItem) => (a.y === b.y ? a.x - b.x : a.y - b.y)
const initialHeight = (id: SectionId) => (id === "telemetry" ? 14 : id === "web" ? 3 : 6)
/** Pack pairs in reading order, with a full row for detailed telemetry. */
export const layoutFor = (order: readonly SectionId[], boxes: Layout["boxes"]): GridLayout => {
	const items: GridItem[] = []
	let x = 0,
		y = 0
	for (const [index, id] of order.entries()) {
		const next = order[index + 1]
		const full = id === "telemetry" || (x === 0 && (next === undefined || next === "telemetry"))
		const saved = Option.getOrUndefined(Arr.findFirst(boxes ?? [], (box) => box.id === id))
		const minW = id === "telemetry" ? 8 : 4
		const w = saved ? Math.max(minW, Math.min(CANONICAL_COLS, saved.w)) : full ? CANONICAL_COLS : 6
		const height = saved?.h ?? initialHeight(id)
		const h = Math.max(3, Math.min(24, height))
		items.push({
			i: id,
			x: Math.max(0, Math.min(CANONICAL_COLS - w, saved?.x ?? x)),
			y: Math.max(0, Math.min(216, saved?.y ?? y)),
			w,
			h,
			minW,
			minH: 3,
			maxH: 24,
		})
		x = full || x !== 0 ? 0 : 6
		if (x === 0) y = bottom(items)
	}
	return normalizeLayout(items, CANONICAL_COLS, "vertical")
}

export const personalGrid = (home: Home, width: number): CanvasGrid<Widget> => {
	const tier = tierForWidth(width)
	const layout = layoutFor(home.order, home.state.layout.boxes)
	return {
		key: "overview",
		widgets: Arr.map(home.order, (id) => ({ id })),
		tier,
		stored: layout,
		layout,
		geometry: { width, cols: tier.cols, rowHeight: GRID_ROW_HEIGHT, gap: tier.margin, padding: [0, 0] },
	}
}

const storePositions = (draft: Layout, layout: GridLayout): Layout => {
	const boxes = Arr.flatMap([...layout].sort(byPosition), ({ i, x, y, w, h }) =>
		isId(i) ? [{ id: i, x, y, w, h }] : [],
	)
	return { ...draft, boxes, order: Arr.map(boxes, (b) => b.id) }
}
export const changeWidgets = (
	draft: Layout,
	home: Home,
	id: SectionId,
	action: typeof EditAction.Type,
): Layout => {
	if (!home.allowed.includes(id)) return draft
	const order = editSections(home.order, id, action)
	if (order === home.order) return draft
	const { boxes, ...prefs } = draft
	if (!boxes) return { ...prefs, order }
	const current = layoutFor(home.order, boxes)
	if (action === "remove")
		return storePositions(
			draft,
			normalizeLayout(
				Arr.filter(current, (item) => item.i !== id),
				CANONICAL_COLS,
				"vertical",
			),
		)
	if (action === "add") {
		const y = bottom(current)
		const last = [...current].sort(byPosition).at(-1)
		const right = last ? last.x + last.w : 0
		const pair =
			last &&
			right <= 6 &&
			id !== "telemetry" &&
			!Arr.some(current, (item) => item.x + item.w > right && item.y + item.h > last.y)
		return storePositions(draft, [
			...current,
			{
				i: id,
				x: pair ? right : 0,
				y: pair ? last.y : y,
				w: pair ? CANONICAL_COLS - right : id === "telemetry" ? CANONICAL_COLS : 6,
				h: initialHeight(id),
			},
		])
	}
	// Narrow screens reorder the widgets in the authored slots, without persisting phone widths.
	return storePositions(
		draft,
		Arr.map([...current].sort(byPosition), (item, i) => ({ ...item, i: order[i] ?? item.i })),
	)
}

const stateOf = (model: HomeModel): GridState => ({
	gesture: model.gesture,
	keyboardMove: model.keyboardMove,
	gridAnnouncement: model.gridAnnouncement,
	layoutWrite: null,
	nextLayoutGeneration: 0,
})
export const previewLayout = (model: HomeModel, grid: CanvasGrid<Widget>) =>
	shownLayoutOf(stateOf(model), grid)

export const gridInput = (model: HomeModel, home: Home, event: typeof GridInput.Type): HomeModel => {
	const draft = model.draft
	if (!draft) return model
	const state = stateOf(model)
	const frame = { canvas: personalGrid(home, model.gridWidth), isEditing: true }
	const update = ({ gesture, keyboardMove, gridAnnouncement }: GridState) => ({
		...model,
		gesture,
		keyboardMove,
		gridAnnouncement,
	})
	const apply = ({ state: next }: GridStep) => {
		const placed = next.layoutWrite
		return placed ? { ...update(next), draft: storePositions(draft, placed.layout) } : update(next)
	}
	switch (event._tag) {
		case "PressedGrip":
			return update(press(state, frame, "drag", event))
		case "PressedResizeHandle":
			return update(press(state, frame, "resize", event))
		case "MovedPointer":
			return update(move(state, frame, event))
		case "ReleasedPointer":
			return apply(release(state, frame, true))
		case "CancelledPointer":
			return { ...model, ...idleGrid }
		case "PressedGripKey":
			return apply(keyboardStep(state, frame, event))
		case "BlurredGrip":
			return state.keyboardMove?.widgetId === event.widgetId
				? apply(endKeyboardMove(state, frame, true))
				: model
	}
}
