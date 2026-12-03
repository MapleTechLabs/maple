/** The destination dialog's form: its Model data, the checks before a save, and the requests it sends. */
import {
	AlertDestinationId,
	AlertDestinationType,
	ChatWorkspaceId,
	isIncidentIoAlertSourceId,
	parseGoogleChatWebhookUrl,
	teamsWebhookUrlProblem,
} from "@maple/domain/http"
import type { V2AlertDestinationCreateParams, V2AlertDestinationUpdateParams } from "@maple/domain/http/v2"
import { type DestinationFormState, MAX_EMAIL_MEMBER_RECIPIENTS } from "@maple/web-data/alerts/form-utils"
import { Option, Schema, String as Str } from "effect"

/** `DestinationFormState` as Model data (`@maple/web-data/alerts/form-utils`). */
export const DestinationForm = Schema.Struct({
	type: AlertDestinationType,
	name: Schema.String,
	enabled: Schema.Boolean,
	webhookUrl: Schema.String,
	integrationKey: Schema.String,
	url: Schema.String,
	signingSecret: Schema.String,
	telegramBotToken: Schema.String,
	telegramChatId: Schema.String,
	incidentIoAlertSourceId: Schema.String,
	incidentIoToken: Schema.String,
	incidentIoStoredAlertSourceId: Schema.String,
	memberUserIds: Schema.Array(Schema.String),
	chatWorkspaceId: Schema.NullOr(ChatWorkspaceId),
	chatConnector: Schema.String,
	chatChannelId: Schema.String,
	chatChannelName: Schema.String,
	linearTeamId: Schema.String,
	linearTeamName: Schema.String,
})
export type DestinationForm = typeof DestinationForm.Type

/** The web-data helpers take the mutable form; the Model holds the readonly one. */
export const toFormState = (form: DestinationForm): DestinationFormState => ({
	...form,
	memberUserIds: [...form.memberUserIds],
})

/** The text fields the dialog edits, by form key. */
export const TextField = Schema.Literals([
	"name",
	"webhookUrl",
	"integrationKey",
	"url",
	"signingSecret",
	"telegramBotToken",
	"telegramChatId",
	"incidentIoAlertSourceId",
	"incidentIoToken",
])
export type TextField = typeof TextField.Type

export const isValidPagerDutyKey = (key: string): boolean => /^[A-Za-z0-9]{32}$/.test(Str.trim(key))
export const isValidTelegramToken = (token: string): boolean =>
	/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(Str.trim(token))

/** The server's own check, so a pasted space link or bare token is caught before save. */
export const isValidGoogleChatWebhookUrl = (raw: string): boolean =>
	Option.isSome(parseGoogleChatWebhookUrl(raw))

/** The form can be sent: a new destination needs its connection, an edit may keep the stored secrets. */
export const isFormReady = (form: DestinationForm, isEditing: boolean): boolean => {
	if (isEditing && Str.trim(form.name).length === 0) return false
	switch (form.type) {
		case "discord":
			return isEditing || Str.trim(form.webhookUrl).length > 0
		case "google-chat":
			return (
				(isEditing && Str.trim(form.webhookUrl).length === 0) ||
				isValidGoogleChatWebhookUrl(form.webhookUrl)
			)
		case "microsoft-teams":
			return (
				(isEditing && Str.trim(form.webhookUrl).length === 0) ||
				teamsWebhookUrlProblem(form.webhookUrl) === null
			)
		case "incident-io":
			return (
				isIncidentIoAlertSourceId(form.incidentIoAlertSourceId) &&
				(Str.trim(form.incidentIoToken).length > 0 ||
					(isEditing &&
						Str.trim(form.incidentIoAlertSourceId) === form.incidentIoStoredAlertSourceId))
			)
		case "telegram":
			return (
				Str.trim(form.telegramChatId).length > 0 &&
				(isEditing || Str.trim(form.telegramBotToken).length > 0)
			)
		case "pagerduty":
			return isEditing && Str.trim(form.integrationKey).length === 0
				? true
				: isValidPagerDutyKey(form.integrationKey)
		case "email":
			return form.memberUserIds.length > 0 && form.memberUserIds.length <= MAX_EMAIL_MEMBER_RECIPIENTS
		case "chat":
			return form.chatWorkspaceId !== null && (isEditing || form.chatChannelId.length > 0)
		case "linear":
			return Str.trim(form.linearTeamId).length > 0
		default:
			return true
	}
}

// The client takes one request shape per payload member, so the union is split on `type` here.
export const createRequest = (payload: V2AlertDestinationCreateParams) => {
	switch (payload.type) {
		case "pagerduty":
			return { payload }
		case "webhook":
			return { payload }
		case "discord":
			return { payload }
		case "telegram":
			return { payload }
		case "google-chat":
			return { payload }
		case "microsoft-teams":
			return { payload }
		case "incident-io":
			return { payload }
		case "email":
			return { payload }
		case "chat":
			return { payload }
		case "linear":
			return { payload }
	}
}

export const updateRequest = (id: AlertDestinationId, payload: V2AlertDestinationUpdateParams) => {
	const params = { id }
	switch (payload.type) {
		case "pagerduty":
			return { params, payload }
		case "webhook":
			return { params, payload }
		case "discord":
			return { params, payload }
		case "telegram":
			return { params, payload }
		case "google-chat":
			return { params, payload }
		case "microsoft-teams":
			return { params, payload }
		case "incident-io":
			return { params, payload }
		case "email":
			return { params, payload }
		case "chat":
			return { params, payload }
		case "linear":
			return { params, payload }
	}
}
