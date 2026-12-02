// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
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
