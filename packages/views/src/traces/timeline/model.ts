import { Schema } from "effect"

// The Timeline tab. The viewport lives in the Model and reaches the DOM as the rows container's
// `--vp0`/`--vpk`.

export const Viewport = Schema.Struct({ startMs: Schema.Number, endMs: Schema.Number })
export type Viewport = typeof Viewport.Type
