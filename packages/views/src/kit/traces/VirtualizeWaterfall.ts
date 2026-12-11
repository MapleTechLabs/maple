// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "effect/ui"
import { Schema } from "effect"
import { VirtualRow } from "../../traces/waterfall/model"
import { virtualize } from "../../traces/waterfall/virtualize"

// The waterfall's virtualizer (Effect UI): the one `../../traces/waterfall/virtualize` runs, keyed
// by span id, measuring every mounted row and scrolling the selected row into view. The scroller
// carries the visible rows' ids, the selection and the search focus as attributes, so the Mount
// sees each change.

export {
	FOCUS_ATTRIBUTE,
	focusValue,
	KEYS_ATTRIBUTE,
	ROW_HEIGHT,
	SELECTED_ATTRIBUTE,
} from "../../traces/waterfall/virtualize"

/** The window the virtualizer computed: rows by index into the visible rows, and the list height. */
export const WaterfallWindow = Schema.Struct({ rows: Schema.Array(VirtualRow), totalSize: Schema.Number })
export type WaterfallWindow = typeof WaterfallWindow.Type

/** On the waterfall's scroller: each new virtual window. */
export const VirtualizeWaterfall = Mount.makeStream("VirtualizeWaterfall", {}, (scroller: HTMLElement) =>
	virtualize<WaterfallWindow>(scroller, (window) => window),
)
