// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { CopyButtonModel, WaitCopyStatus, WriteClipboard } from "@maple/views/kit/CopyButton"
import { KeyValue } from "@maple/views/kit/KeyValue"
import { Number as Num, Schema } from "effect"

// A key-value pair with a copy button (Effect UI), as `keyValue` with `copy` draws it: it owns the
// copy status, so a page lists values to paste elsewhere without keeping a status per value.

export const CopyKeyValueProps = Schema.Struct({
	label: Schema.String,
	value: Schema.String,
	mono: Schema.optional(Schema.Boolean),
})
export type CopyKeyValueProps = typeof CopyKeyValueProps.Type

const Msg = UiSchema.TaggedEnum({
	ClickedCopy: {},
	SucceededWriteClipboard: { generation: Schema.Finite },
	FailedWriteClipboard: { generation: Schema.Finite },
	CompletedWaitCopyStatus: { generation: Schema.Finite },
})

/** One value to copy, keyed by its parent; `CopyKeyValue(h, { key, props: { label, value } })`. */
export const CopyKeyValue = Html.component({
	name: "CopyKeyValue",
	props: CopyKeyValueProps,
	model: CopyButtonModel,
	message: Msg,
}).make({
	init: () => ({ status: "idle", generation: 0 }),
	update: {
		ClickedCopy: ($) => {
			const generation = Num.increment($.model.generation)
			return $.evolve({ generation }).run(WriteClipboard.make({ text: $.props.value, generation }))
		},
		// A result shows only when it is the latest copy's; its hold starts with it.
		SucceededWriteClipboard: ($, { generation }) =>
			generation === $.model.generation
				? $.evolve({ status: "copied" }).run(WaitCopyStatus.make({ generation }))
				: $.model,
		FailedWriteClipboard: ($, { generation }) =>
			generation === $.model.generation
				? $.evolve({ status: "error" }).run(WaitCopyStatus.make({ generation }))
				: $.model,
		CompletedWaitCopyStatus: ($, { generation }) =>
			generation === $.model.generation ? $.evolve({ status: "idle" }) : $.model,
	},
	view: (h, model) =>
		KeyValue(
			h,
			{
				label: h.props.label,
				mono: h.props.mono ?? true,
				copy: { status: model.status, onCopy: Msg.ClickedCopy() },
			},
			[h.props.value],
		),
})
