/** The grid's layout shapes: a placed tile in grid units, and what one drop writes. */
import { Schema } from "effect"

/** `GridItem` (`@maple/grid-engine`): one placed tile in grid units. */
export const GridItem = Schema.Struct({
	i: Schema.String,
	x: Schema.Number,
	y: Schema.Number,
	w: Schema.Number,
	h: Schema.Number,
	minW: Schema.optionalKey(Schema.Number),
	maxW: Schema.optionalKey(Schema.Number),
	minH: Schema.optionalKey(Schema.Number),
	maxH: Schema.optionalKey(Schema.Number),
})

/** The tiles one finished drag, resize or keyboard drop writes. */
export const LayoutChange = Schema.Struct({
	i: Schema.String,
	x: Schema.Number,
	y: Schema.Number,
	w: Schema.Number,
	h: Schema.Number,
})
export type LayoutChange = typeof LayoutChange.Type

export const PixelRect = Schema.Struct({
	left: Schema.Number,
	top: Schema.Number,
	width: Schema.Number,
	height: Schema.Number,
})

const pickupFields = {
	origin: Schema.Array(GridItem),
	preview: Schema.Array(GridItem),
	/** Stored boxes under the previous drop at pickup, until a board update replaces them. */
	pendingBase: Schema.Array(GridItem),
}

/** An in-progress pointer drag or resize over the grid. */
export const GridGesture = Schema.Struct({
	kind: Schema.Literals(["drag", "resize"]),
	widgetId: Schema.String,
	startX: Schema.Number,
	startY: Schema.Number,
	/** Pointer travel since the press. */
	dx: Schema.Number,
	dy: Schema.Number,
	/** Past the 3 px threshold: until then a press is still a click. */
	isStarted: Schema.Boolean,
	/** The canonical grid's columns and container at the press: either changing cancels the gesture. */
	cols: Schema.Number,
	key: Schema.String,
	/** The grid's viewport position at the first frame; auto-scrolling moves it under the pointer. */
	gridOrigin: Schema.NullOr(Schema.Struct({ left: Schema.Number, top: Schema.Number })),
	/** The tile's box when it was picked up, inside the grid's padding box. */
	rect: PixelRect,
	...pickupFields,
})
export type GridGesture = typeof GridGesture.Type

/** A tile picked up from its grip with Space. */
export const KeyboardMove = Schema.Struct({
	widgetId: Schema.String,
	label: Schema.String,
	cols: Schema.Number,
	key: Schema.String,
	...pickupFields,
})
export type KeyboardMove = typeof KeyboardMove.Type

const layoutWriteFields = {
	/** Which write this is: a result for an older one is ignored. */
	generation: Schema.Number,
	/** The container the dropped layout belongs to. */
	key: Schema.String,
	layout: Schema.Array(GridItem),
	changes: Schema.Array(LayoutChange),
	/** Prior saved boxes still drawn independently of this write. */
	pendingBase: Schema.Array(GridItem),
}

/**
 * The last drop's write. `Saving` and `Saved` draw the dropped layout until the store echoes it;
 * `Failed` draws the stored one again and keeps the write for Retry.
 */
export const LayoutWrite = Schema.Union([
	Schema.TaggedStruct("Saving", layoutWriteFields),
	Schema.TaggedStruct("Saved", layoutWriteFields),
	Schema.TaggedStruct("Failed", layoutWriteFields),
])
export type LayoutWrite = typeof LayoutWrite.Type
