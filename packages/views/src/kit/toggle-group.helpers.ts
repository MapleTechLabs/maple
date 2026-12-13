import { Number as Num, Array as Arr, Option, Schema } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"

// Framework-free state, ids and helpers the Effect UI kit reads.

export const Message = /* @__PURE__ */ defineMessageUnion({
	ClickedItem: { value: Schema.String, index: Schema.Finite },
	PressedArrowKey: { index: Schema.Finite },
	CompletedFocusItem: {},
})
export type Message = typeof Message.Type

export const arrowTarget = (key: string, index: number, count: number): Option.Option<number> => {
	if (key === "ArrowRight" || key === "ArrowDown")
		return Option.some(Num.remainder(Num.increment(index), count))
	if (key === "ArrowLeft" || key === "ArrowUp")
		return Option.some(Num.remainder(Num.sum(Num.decrement(index), count), count))
	if (key === "Home") return Option.some(0)
	if (key === "End") return Option.some(Num.decrement(count))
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
