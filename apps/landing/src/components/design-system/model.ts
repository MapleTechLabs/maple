// @effect-diagnostics experimentalApiUsage:off
import { Schema } from "effect"
import { UiSchema, type View } from "effect/ui"
import type { Html } from "effect/ui/html"

export const State = Schema.Struct({
	checked: Schema.Boolean,
	value: Schema.String,
	settings: Schema.Record(Schema.String, Schema.String),
})
export const Msg = UiSchema.TaggedEnum({
	Toggle: {},
	SetChecked: { checked: Schema.Boolean },
	SetAll: { selected: Schema.Boolean },
	Pick: { name: Schema.String, value: Schema.String },
	Change: { value: Schema.String },
	Move: { value: Schema.String, id: Schema.String },
	Focused: {},
})
type Message = typeof Msg.Type
export type Example = (h: Html.H<Message>, model: typeof State.Type) => View.Content<Message>

export type Controls = Readonly<Record<string, readonly [string, ...string[]]>>

// Keep the kit's literal unions intact and use the first option for the initial preview.
export function choice<const Options extends Controls, Key extends keyof Options & string>(
	model: typeof State.Type,
	controls: Options,
	name: Key,
): Options[Key][number] {
	const values = controls[name]
	return values.find((value) => value === model.settings[name]) ?? values[0]
}
