import { Number as Num, Schema, Array as Arr, String as Str } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

/**
 * Base UI `OTPField`: one digit per slot. Typing fills from the slot and moves focus on,
 * Backspace on an empty slot clears the previous one. The hidden input carries the joined code.
 */

/** Base UI's `validationType`: which characters a slot accepts. */
export const Validation = Schema.Literals(["numeric", "alphanumeric"])
export type Validation = typeof Validation.Type

export const Model = Schema.Struct({
	id: Schema.String,
	slots: Schema.Array(Schema.String),
	validation: Validation,
	/** `normalizeValue={(value) => value.toUpperCase()}`. */
	isUppercase: Schema.Boolean,
})
export type Model = typeof Model.Type

export const init = (config: {
	id: string
	length: number
	value?: string
	validation?: Validation
	isUppercase?: boolean
}): Model => ({
	id: config.id,
	slots: Array.from({ length: config.length }, (_, index) => config.value?.[index] ?? ""),
	validation: config.validation ?? "numeric",
	isUppercase: config.isUppercase ?? false,
})

/** Every slot is filled (Base UI's `complete` state). */
export const isComplete = (model: Model): boolean => Arr.every(model.slots, (slot) => slot !== "")

export const REJECTED = { numeric: /\D/g, alphanumeric: /[^a-zA-Z0-9]/g } as const
export const SLOT_PATTERN = { numeric: "\\d", alphanumeric: "[a-zA-Z0-9]" } as const
export const INPUT_MODE = { numeric: "numeric", alphanumeric: "text" } as const

export const normalize = (model: Model, text: string): string => {
	const valid = Str.replace(REJECTED[model.validation], "")(text)
	return model.isUppercase ? Str.toUpperCase(valid) : valid
}

export const valueOf = (model: Model): string => Arr.join(model.slots, "")

/** Base UI ids: the first slot is the field id, the rest `<id>-<n>`. */
export const slotId = (id: string, index: number): string =>
	index === 0 ? id : `${id}-${Num.increment(index)}`

/** The roving tab stop: the first empty slot, else the last. */
export const activeIndex = (model: Model): number => {
	const empty = model.slots.indexOf("")
	return empty === -1 ? Num.decrement(model.slots.length) : empty
}
