import { Option, Record, Schema } from "effect"
import { CopyStatus } from "../copy-button.helpers"

// The framework-free part of `./attributes-panel`: what Effect UI code takes from it.

// The log attributes panel's state: the attribute
// search, which collapsibles (namespace groups, JSON values, "Maple internal") are open, and the
// status of the last copy. What the panel shows comes in as view inputs.

export const AttributeSource = Schema.Literals(["log", "resource"])
export type AttributeSource = typeof AttributeSource.Type

export const CopyState = Schema.Struct({ id: Schema.String, status: CopyStatus, generation: Schema.Number })

export const Model = Schema.Struct({
	id: Schema.String,
	search: Schema.String,
	/** Toggled collapsibles by key; one never toggled shows its default. */
	open: Schema.Record(Schema.String, Schema.Boolean),
	copy: CopyState,
})
export type Model = typeof Model.Type

export const init = (id: string): Model => ({
	id,
	search: "",
	open: {},
	copy: { id: "", status: "idle", generation: 0 },
})

/** A collapsible's open state: toggled, else its default. */
export const isOpen = (model: Model, key: string, defaultOpen: boolean): boolean =>
	Option.getOrElse(Record.get(model.open, key), () => defaultOpen)

/** The copy status a control with this id shows. */
export const copyStatusOf = (model: Model, id: string): CopyStatus =>
	model.copy.id === id ? model.copy.status : "idle"
