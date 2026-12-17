import { VercelDiscoverResponse, VercelProjectScope } from "@maple/domain/http"
import { Schema } from "effect"

// The Vercel card's data shapes (shared by the Model and the Messages).

/** What the configuration dialog is open on: connecting, the drains' settings, or a new token. */
export const VercelConfigureTarget = Schema.Literals(["connect", "configure", "token"])

export type VercelConfigureTarget = typeof VercelConfigureTarget.Type

export const VercelSignal = Schema.Literals([
	"logsEnabled",
	"tracesEnabled",
	"aiGatewayEnabled",
	"speedInsightsEnabled",
	"webAnalyticsEnabled",
	"auditLogEnabled",
])

export type VercelSignal = typeof VercelSignal.Type

/** `VercelDraft` (`vercel-model.ts`) as a Schema. */
export const VercelDraftSchema = Schema.Struct({
	projectScope: VercelProjectScope,
	projectIds: Schema.Array(Schema.String),
	samplingRate: Schema.Number,
	logsEnabled: Schema.Boolean,
	tracesEnabled: Schema.Boolean,
	aiGatewayEnabled: Schema.Boolean,
	speedInsightsEnabled: Schema.Boolean,
	webAnalyticsEnabled: Schema.Boolean,
	auditLogEnabled: Schema.Boolean,
})

export type VercelPickableProject = VercelDiscoverResponse["projects"][number]
