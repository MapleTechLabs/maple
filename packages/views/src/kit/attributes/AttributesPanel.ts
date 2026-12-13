// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command } from "effect/ui"
import { Html } from "effect/ui/html"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { Number as Num, Effect, Record as Rec, Schema } from "effect"
import { init } from "./attributes-panel.helpers"
import { afterCopyStatusHold } from "../copy-button.helpers"
import {
	AttributesPanelEvents,
	AttributesPanelMessage,
	AttributesPanelModel,
	isOpen,
} from "./AttributesPanelMessage"
import { AttributesPanelView, AttributesTableView } from "./AttributesView"

// The log attributes panel (Effect UI), as `../../ui/attributes/attributes-panel` keeps it: the
// panel owns its search, its open collapsibles and the last copy's status. What it shows comes in
// as props; a row's Filter or Exclude is an event.

export { AttributesPanelEvents, AttributesPanelMessage, AttributesPanelModel } from "./AttributesPanelMessage"

/** Writes the clipboard; a refused write is `FailedWriteAttributeClipboard`. */
export const WriteAttributeClipboard = Command.make(
	"WriteAttributeClipboard",
	{ args: { text: Schema.String, generation: Schema.Number } },
	({ text, generation }) =>
		Effect.map(writeClipboard(text), (isOk) =>
			isOk
				? AttributesPanelMessage.SucceededWriteAttributeClipboard({ generation })
				: AttributesPanelMessage.FailedWriteAttributeClipboard({ generation }),
		),
)

/** Holds a finished copy's status for 2s. */
export const WaitAttributeCopyStatus = Command.make(
	"WaitAttributeCopyStatus",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		afterCopyStatusHold(AttributesPanelMessage.CompletedWaitAttributeCopyStatus({ generation })),
)

const AttributesPanelProps = Schema.Struct({
	/** Scopes the search input's and the collapsibles' ids. */
	id: Schema.String,
	logAttributes: Schema.Record(Schema.String, Schema.String),
	resourceAttributes: Schema.Record(Schema.String, Schema.String),
	/** Every attribute row grows "Filter" / "Exclude" hover actions. */
	canFilter: Schema.Boolean,
	/** The log section's heading (apps/local-ui says "Log attributes"). */
	logTitle: Schema.optional(Schema.String),
	/** The dashboard renders commit SHAs as commit links; apps/local-ui shows them as text. */
	hasCommitShaValues: Schema.optional(Schema.Boolean),
})
export type AttributesPanelProps = typeof AttributesPanelProps.Type

const AttributesPanelDef = Html.component({
	name: "AttributesPanel",
	props: AttributesPanelProps,
	model: AttributesPanelModel,
	message: AttributesPanelMessage,
	events: AttributesPanelEvents,
})

/** The log attributes panel: `AttributesPanel(h, { key, props, onEmit })`. */
export const AttributesPanel = AttributesPanelDef.make({
	init: ({ props }) => init(props.id),
	update: {
		ChangedSearch: ($, { text }) => $.evolve({ search: text }),
		ToggledCollapsible: ($, { key, defaultOpen }) =>
			$.evolve({ open: (open) => Rec.set(open, key, !isOpen($.model, key, defaultOpen)) }),
		ClickedCopy: ($, { copyId, text }) => {
			const generation = Num.increment($.model.copy.generation)
			return $.evolve({ copy: { id: copyId, status: "idle", generation } }).run(
				WriteAttributeClipboard.make({ text, generation }),
			)
		},
		// A result shows only when it is the latest copy's; its hold starts with it.
		SucceededWriteAttributeClipboard: ($, { generation }) =>
			generation === $.model.copy.generation
				? $.evolve({ copy: { ...$.model.copy, status: "copied" } }).run(
						WaitAttributeCopyStatus.make({ generation }),
					)
				: $.model,
		FailedWriteAttributeClipboard: ($, { generation }) =>
			generation === $.model.copy.generation
				? $.evolve({ copy: { ...$.model.copy, status: "error" } }).run(
						WaitAttributeCopyStatus.make({ generation }),
					)
				: $.model,
		CompletedWaitAttributeCopyStatus: ($, { generation }) =>
			generation === $.model.copy.generation
				? $.evolve({ copy: { ...$.model.copy, status: "idle" } })
				: $.model,
		ClickedFilter: ($, filter) => $.emit(AttributesPanelEvents.ChoseAttributeFilter(filter)),
	},
	view: (h, model) => AttributesPanelView(h, model, h.props),
})

const AttributesTableProps = Schema.Struct({
	id: Schema.String,
	attributes: Schema.Record(Schema.String, Schema.String),
	title: Schema.String,
})
export type AttributesTableProps = typeof AttributesTableProps.Type

/** A bare attributes table: ungrouped, unsearched, copy only. */
export const AttributesTable = Html.component({
	name: "AttributesTable",
	props: AttributesTableProps,
	model: AttributesPanelModel,
	message: AttributesPanelMessage,
}).make({
	init: ({ props }) => init(props.id),
	// The same handlers as the panel's; a table has no filter actions to report.
	update: {
		ChangedSearch: ($, { text }) => $.evolve({ search: text }),
		ToggledCollapsible: ($, { key, defaultOpen }) =>
			$.evolve({ open: (open) => Rec.set(open, key, !isOpen($.model, key, defaultOpen)) }),
		ClickedCopy: ($, { copyId, text }) => {
			const generation = Num.increment($.model.copy.generation)
			return $.evolve({ copy: { id: copyId, status: "idle", generation } }).run(
				WriteAttributeClipboard.make({ text, generation }),
			)
		},
		// A result shows only when it is the latest copy's; its hold starts with it.
		SucceededWriteAttributeClipboard: ($, { generation }) =>
			generation === $.model.copy.generation
				? $.evolve({ copy: { ...$.model.copy, status: "copied" } }).run(
						WaitAttributeCopyStatus.make({ generation }),
					)
				: $.model,
		FailedWriteAttributeClipboard: ($, { generation }) =>
			generation === $.model.copy.generation
				? $.evolve({ copy: { ...$.model.copy, status: "error" } }).run(
						WaitAttributeCopyStatus.make({ generation }),
					)
				: $.model,
		CompletedWaitAttributeCopyStatus: ($, { generation }) =>
			generation === $.model.copy.generation
				? $.evolve({ copy: { ...$.model.copy, status: "idle" } })
				: $.model,
		ClickedFilter: ($) => $.model,
	},
	view: (h, model) => AttributesTableView(h, model, h.props),
})
