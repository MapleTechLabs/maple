import { Schema } from "effect"
import * as PricingCards from "./pricing-cards"

// `/select-plan`: the trial pitch, or for a returning subscriber whose plan lapsed, the reactivation framing,
// over the same pricing cards.

export const Model = Schema.TaggedStruct("SelectPlan", { pricing: PricingCards.Model })

export type Model = typeof Model.Type
