// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { SelectControl, selectOptions } from "@maple/views/kit/SelectControl"
import { makeIsland } from "../effect-island/island"

/**
 * The kit's select for `.astro` pages whose own script reads the form. The value sits in a hidden
 * input called `name`, which fires `input` and `change` on a pick, as a native select would.
 */
const Props = Schema.Struct({
	/** Unique on the page. A `<label for>` points at `selectControlId(id)`. */
	id: Schema.String,
	name: Schema.String,
	initialValue: Schema.String,
	options: Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })),
	/** Names the trigger when no `<label for>` does. */
	ariaLabel: Schema.optionalKey(Schema.String),
	/** On the trigger: its size. */
	className: Schema.optionalKey(Schema.String),
})

const Message = UiSchema.TaggedEnum({ Picked: { value: Schema.String } })

const fieldId = (id: string): string => `${id}-field`

const AnnouncePick = Command.make(
	"AnnouncePick",
	{ args: { id: Schema.String, value: Schema.String } },
	({ id, value }) =>
		Effect.sync(() => {
			const field = document.getElementById(fieldId(id))
			if (field instanceof HTMLInputElement) {
				// Listeners read the field, and the view may not have drawn the new value yet.
				field.value = value
				field.dispatchEvent(new Event("input", { bubbles: true }))
				field.dispatchEvent(new Event("change", { bubbles: true }))
			}
			return Component.noop
		}),
)

const component = Html.component({
	name: "FormSelect",
	props: Props,
	model: Schema.Struct({ value: Schema.String }),
	message: Message,
}).make({
	init: ({ props }) => ({ value: props.initialValue }),
	update: {
		Picked: ($, { value }) =>
			value === $.model.value
				? $.model
				: $.evolve({ value }).run(AnnouncePick.make({ id: $.props.id, value })),
	},
	view: (h, model) =>
		h.div.class("shrink-0").children(
			h.input.attrs({ type: "hidden", id: fieldId(h.props.id), name: h.props.name }).value(model.value),
			SelectControl(h, {
				id: h.props.id,
				value: model.value,
				entries: selectOptions(h.props.options),
				ariaLabel: h.props.ariaLabel,
				className: h.props.className,
				alignItemWithTrigger: false,
				onChange: (value) => Message.Picked({ value }),
			}),
		),
})

export const FormSelect = makeIsland({ component, Props })
