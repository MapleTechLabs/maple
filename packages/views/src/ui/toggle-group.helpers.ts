import { Array as Arr, Option, Schema } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"

// The framework-free part of `./toggle-group`: what Effect UI code takes from it.

export const Message = /* @__PURE__ */ defineMessageUnion({
	ClickedItem: { value: Schema.String, index: Schema.Finite },
	PressedArrowKey: { index: Schema.Finite },
	CompletedFocusItem: {},
})
export type Message = typeof Message.Type

export const arrowTarget = (key: string, index: number, count: number): Option.Option<number> => {
	if (key === "ArrowRight" || key === "ArrowDown") return Option.some((index + 1) % count)
	if (key === "ArrowLeft" || key === "ArrowUp") return Option.some((index - 1 + count) % count)
	if (key === "Home") return Option.some(0)
	if (key === "End") return Option.some(count - 1)
	return Option.none()
}

export const Model = Schema.Struct({
	label: Schema.String,
	isMultiple: Schema.Boolean,
	values: Schema.Array(Schema.String),
	highlightedIndex: Schema.Finite,
})
export type Model = typeof Model.Type

export const init = (config: {
	label: string
	isMultiple?: boolean
	values: ReadonlyArray<string>
}): Model => ({
	label: config.label,
	isMultiple: config.isMultiple ?? false,
	values: config.values,
	highlightedIndex: 0,
})

const toggled = (model: Model, value: string): ReadonlyArray<string> => {
	const isPressed = model.values.includes(value)
	if (model.isMultiple)
		return isPressed ? Arr.filter(model.values, (v) => v !== value) : [...model.values, value]
	return isPressed ? [] : [value]
}

/** The pressed values and the roving tab stop; focusing the item is the caller's. */
export const update = (model: Model, message: Message): Model =>
	Message.match<Model>(message, {
		ClickedItem: ({ value, index }) => ({
			...model,
			values: toggled(model, value),
			highlightedIndex: index,
		}),
		PressedArrowKey: ({ index }) => ({ ...model, highlightedIndex: index }),
		CompletedFocusItem: () => model,
	})
