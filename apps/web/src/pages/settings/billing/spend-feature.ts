/** The metered features a spend cap can be set on. */
import { Schema } from "effect"

export const SpendFeatureId = Schema.Literals([
	"logs",
	"traces",
	"metrics",
	"profiles",
	"browser_sessions",
	"product_events",
	"ai_credits",
])
export type SpendFeatureId = typeof SpendFeatureId.Type
