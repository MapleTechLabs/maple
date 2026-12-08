// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The destination dialog's component: props, Model and reads. */
import { Html } from "effect/ui/html"
import { AsyncResult } from "effect/reactivity"
import * as ChatConnect from "../../pages/alerts/model/shared/chat-connect"
import { ListOrgMembers } from "../../queries/oncall"
import { isUsable, ListChatConnectors, ListChatChannels, ListLinearTeams, ReadLinearStatus } from "./data"
import {
	DestinationDialogEvents,
	DestinationDialogMessage as Msg,
	DestinationDialogModel,
	type DestinationDialogModel as Model,
	DestinationDialogProps,
} from "./messages"

export const DestinationDialogDef = Html.component({
	name: "DestinationDialog",
	props: DestinationDialogProps,
	model: DestinationDialogModel,
	message: Msg,
	events: DestinationDialogEvents,
	queries: {
		// The provider picker reads them; it shows only for a new, unlocked destination.
		connectors: {
			query: ListChatConnectors,
			args: ({ props, model }) =>
				props.editingId === null && !model.isProviderLocked ? { orgId: props.orgId } : undefined,
			onChange: (result) =>
				AsyncResult.isSuccess(result) && !result.waiting
					? Msg.AnsweredConnectors({ connectors: result.value })
					: undefined,
		},
		channels: {
			query: ListChatChannels,
			args: ({ props, model }) =>
				model.form.type === "chat" && model.form.chatWorkspaceId !== null
					? { orgId: props.orgId, workspaceId: model.form.chatWorkspaceId }
					: undefined,
		},
		members: {
			query: ListOrgMembers,
			args: ({ props, model }) =>
				model.form.type === "email" && props.isEmailAvailable ? { orgId: props.orgId } : undefined,
		},
		linearStatus: {
			query: ReadLinearStatus,
			args: ({ props, model }) => (model.form.type === "linear" ? { orgId: props.orgId } : undefined),
			onChange: (result) =>
				AsyncResult.isWaiting(result) || AsyncResult.isInitial(result)
					? undefined
					: Msg.AnsweredLinearStatus(),
		},
		linearTeams: {
			query: ListLinearTeams,
			args: ({ props, model, queries }) =>
				model.form.type === "linear" &&
				!model.linear.isRecheckingStatus &&
				AsyncResult.isSuccess(queries.linearStatus) &&
				isUsable(queries.linearStatus.value)
					? { orgId: props.orgId }
					: undefined,
			onChange: (result) =>
				AsyncResult.isWaiting(result)
					? undefined
					: AsyncResult.isSuccess(result)
						? Msg.AnsweredLinearTeams({ teams: result.value })
						: AsyncResult.isFailure(result)
							? Msg.FailedLinearTeams()
							: undefined,
		},
	},
})

export type DestinationDialogQueries = Parameters<
	Parameters<typeof DestinationDialogDef.view>[0]
>[0]["queries"]

/** The dialog as it opens on its props. */
export const entryModel = (props: DestinationDialogProps): Model => ({
	form: props.form,
	isProviderLocked: props.isProviderLocked,
	isSaving: false,
	telegramChats: null,
	telegramError: null,
	isDetectingChats: false,
	memberQuery: "",
	channelQuery: "",
	chatConnect: ChatConnect.init(),
	linear: { isConnecting: false, connectAttempt: 0, connectNote: null, isRecheckingStatus: false },
	brokenLogos: [],
})
