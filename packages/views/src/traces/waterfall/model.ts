import { Schema } from "effect"

// The Waterfall tab's state.

/** One rendered row of the virtual window, by its index into the visible rows. */
export const VirtualRow = Schema.Struct({ index: Schema.Number, start: Schema.Number })
export type VirtualRow = typeof VirtualRow.Type
