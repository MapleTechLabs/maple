import { VercelDiscoverResponse, VercelProjectScope, VercelTeam } from "@maple/domain/http"
import { Schema } from "effect"
import * as Dialog from "@maple/views/kit/dialog.helpers"
import * as Field from "@maple/views/kit/field.helpers"
import * as RadioGroup from "@maple/views/kit/radio-group.helpers"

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

export const VercelConfigureModel = Schema.Struct({
	target: VercelConfigureTarget,
	dialog: Dialog.Model,
	/** "Forward less from Vercel?", nested in the dialog. */
	confirm: Dialog.Model,
	token: Field.Model,
	/** The token's teams once looked up; the team step shows while there are several. */
	teams: Schema.NullOr(Schema.Array(VercelTeam)),
	team: RadioGroup.Model,
	/** The picked team's projects: the settings step shows once they are known. */
	projects: Schema.NullOr(VercelDiscoverResponse.fields.projects),
	draft: VercelDraftSchema,
	projectQuery: Schema.String,
	error: Schema.NullOr(Schema.String),
	isLookingUp: Schema.Boolean,
	isSaving: Schema.Boolean,
})

export type VercelConfigureModel = typeof VercelConfigureModel.Type

export const VercelCardModel = Schema.Struct({
	isSyncing: Schema.Boolean,
	isReapplying: Schema.Boolean,
	configure: Schema.NullOr(VercelConfigureModel),
})

export type VercelCardModel = typeof VercelCardModel.Type
