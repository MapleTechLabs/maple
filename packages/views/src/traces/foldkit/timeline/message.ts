import * as Select from "@maple/views/ui/select"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"

export const Message = /* @__PURE__ */ defineMessageUnion({
	CompletedReadSidebarWidth: { width: Schema.NullOr(Schema.Number) },
	MeasuredScroller: { width: Schema.Number, height: Schema.Number },
	ScrolledBody: { scrollTop: Schema.Number },
	CompletedScrollRequest: {},
	CompletedFocusSearch: {},
	ChangedSearch: { query: Schema.String },
	ClickedClearSearch: {},
	PressedSearchKey: { key: Schema.String, isShift: Schema.Boolean },
	PressedTimelineKey: { key: Schema.String, isShift: Schema.Boolean },
	ClickedRow: { spanId: Schema.String },
	DoubleClickedRow: { spanId: Schema.String },
	ClickedToggleCollapse: { spanId: Schema.String },
	/** ⌥-click: the whole subtree opens or closes with the span. */
	AltClickedToggleCollapse: { spanId: Schema.String },
	GotColorBySelectMessage: { message: Select.Message },
	HoveredRow: { spanId: Schema.NullOr(Schema.String) },
	ClickedCollapseOneLevel: {},
	ClickedExpandOneLevel: {},
	ClickedCollapseAll: {},
	ClickedExpandAll: {},
	ClickedFit: {},
	ClickedShortcuts: {},
	ClickedCloseShortcuts: {},
	/** A color-by option picked (`colorByFieldId`). */
	SelectedColorBy: { colorBy: Schema.String },
})
export type Message = typeof Message.Type

/** What the page acts on: the span selection and the color scheme are TraceViewTabs state. */
export const OutMessage = /* @__PURE__ */ defineMessageUnion({
	SelectedSpan: { spanId: Schema.String },
	ChangedColorBy: { colorBy: Schema.String },
})
export type OutMessage = typeof OutMessage.Type
