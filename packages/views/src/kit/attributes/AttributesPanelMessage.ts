// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Schema } from "effect"
import { AttributeSource, Model } from "../../ui/attributes/attributes-panel.helpers"

// The attributes panel's Model, messages and events, apart from its views so the row and the
// section can name them.

export { AttributeSource, copyStatusOf, isOpen } from "../../ui/attributes/attributes-panel.helpers"

/** `../../ui/attributes/attributes-panel`'s Model: the search, toggled collapsibles and the last copy. */
export const AttributesPanelModel = Model
export type AttributesPanelModel = typeof AttributesPanelModel.Type

export const AttributesPanelMessage = UiSchema.TaggedEnum({
	ChangedSearch: { text: Schema.String },
	ToggledCollapsible: { key: Schema.String, defaultOpen: Schema.Boolean },
	ClickedCopy: { copyId: Schema.String, text: Schema.String },
	SucceededWriteAttributeClipboard: { generation: Schema.Number },
	FailedWriteAttributeClipboard: { generation: Schema.Number },
	CompletedWaitAttributeCopyStatus: { generation: Schema.Number },
	ClickedFilter: {
		source: AttributeSource,
		key: Schema.String,
		value: Schema.String,
		negated: Schema.Boolean,
	},
})
export type AttributesPanelMessage = typeof AttributesPanelMessage.Type

/** A row's Filter or Exclude: the parent adds the attribute filter. */
export const AttributesPanelEvents = UiSchema.TaggedEnum({
	ChoseAttributeFilter: {
		source: AttributeSource,
		key: Schema.String,
		value: Schema.String,
		negated: Schema.Boolean,
	},
})
export type AttributesPanelEvents = typeof AttributesPanelEvents.Type
