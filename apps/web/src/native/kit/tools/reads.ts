import { type AiToolsSelection } from "@maple/web-data/warehouse/ai-session-tools"
import { Schema } from "effect"

// The reads both tools pages make, as Effects returning the Model's shapes.

/** A read's selection as data. */
export const Selection = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	tool: Schema.UndefinedOr(Schema.String),
	model: Schema.UndefinedOr(Schema.String),
	service: Schema.UndefinedOr(Schema.String),
	env: Schema.UndefinedOr(Schema.String),
	search: Schema.UndefinedOr(Schema.String),
	failingOnly: Schema.UndefinedOr(Schema.Boolean),
})
export type Selection = typeof Selection.Type

export const toInput = (selection: Selection): AiToolsSelection => ({ ...selection })
