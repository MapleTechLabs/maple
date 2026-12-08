/** The escalation policy as its form edits it: per severity, destinations and a confidence floor. */
import { Schema } from "effect"

export const ConfidenceChoice = Schema.Literals(["any", "low", "medium", "high"])
export type ConfidenceChoice = typeof ConfidenceChoice.Type

export const RuleDraft = Schema.Struct({
	destinationIds: Schema.Array(Schema.String),
	minConfidence: ConfidenceChoice,
})
export type RuleDraft = typeof RuleDraft.Type
export const PolicyDraft = Schema.Struct({
	enabled: Schema.Boolean,
	critical: RuleDraft,
	high: RuleDraft,
	medium: RuleDraft,
	low: RuleDraft,
})
export type PolicyDraft = typeof PolicyDraft.Type
