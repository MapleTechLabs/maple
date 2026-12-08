import { Option, Record, Schema } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

export const Remembered = Schema.Record(Schema.String, Schema.Boolean)

export const SectionState = Schema.Struct({
	isOpen: Schema.Boolean,
	isShowingAll: Schema.Boolean,
	search: Schema.String,
})
export type SectionState = typeof SectionState.Type

export const Model = Schema.Struct({
	/** Remembered open state by section key; a key never toggled falls back to its default. */
	remembered: Remembered,
	sections: Schema.Record(Schema.String, SectionState),
})
export type Model = typeof Model.Type

export const init = (): Model => ({ remembered: {}, sections: {} })

/** A section's state; `defaultOpen` applies until the user toggles it on any page. */
export const sectionOf = (model: Model, key: string, defaultOpen = true): SectionState =>
	Option.getOrElse(Record.get(model.sections, key), () => ({
		isOpen: model.remembered[key] ?? defaultOpen,
		isShowingAll: false,
		search: "",
	}))
