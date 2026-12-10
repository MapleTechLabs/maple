import { type LinearIntegrationStatus } from "@maple/domain/http"
import { Schema } from "effect"
import { FeatureSwitchesModel } from "./feature-switches"

// The Linear card's own state: the feature switches, each toggle saved at once.

/** The `INTEGRATION_FEATURES.linear` switches, as the card edits them. */
export const LinearFeatureSwitches = Schema.Struct({
	openIssuesEnabled: Schema.Boolean,
	updateCommentsEnabled: Schema.Boolean,
	reopenIssuesEnabled: Schema.Boolean,
	resolveCommentsEnabled: Schema.Boolean,
})

export type LinearFeatureSwitches = typeof LinearFeatureSwitches.Type

export const LinearFeatureFlag = Schema.Literals([
	"openIssuesEnabled",
	"updateCommentsEnabled",
	"reopenIssuesEnabled",
	"resolveCommentsEnabled",
])

/** The switches as saved; an older API that sends none has every one on. */
export const savedLinearFeatures = (status: LinearIntegrationStatus | null): LinearFeatureSwitches => ({
	openIssuesEnabled: status?.features?.openIssuesEnabled ?? true,
	updateCommentsEnabled: status?.features?.updateCommentsEnabled ?? true,
	reopenIssuesEnabled: status?.features?.reopenIssuesEnabled ?? true,
	resolveCommentsEnabled: status?.features?.resolveCommentsEnabled ?? true,
})

export const LinearCardModel = Schema.Struct({ features: FeatureSwitchesModel(LinearFeatureSwitches) })

export type LinearCardModel = typeof LinearCardModel.Type
