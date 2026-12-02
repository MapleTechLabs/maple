/** The Foldkit destination dialog in a state, for its baselines. Deleted with the Foldkit dialog. */
import { AsyncData } from "foldkit"
import { Array as Arr, Option, Result } from "effect"
import * as ChatFields from "../../../page/alerts/destination/chat-fields"
import * as Dialog from "../../../page/alerts/destination/dialog"
import * as EmailFields from "../../../page/alerts/destination/email-fields"
import * as LinearFields from "../../../page/alerts/destination/linear-fields"
import * as ChatConnect from "../../../page/alerts/shared/chat-connect"
import { DIALOG_ID, type DestinationState } from "./states"

const settledOpen = (model: Dialog.Model): Dialog.Model => ({
	...model,
	dialog: { ...model.dialog, animation: { ...model.dialog.animation, transitionState: "Idle" } },
})

const chatOf = (state: DestinationState, model: Dialog.Model): ChatFields.Model => {
	const mounted = ChatFields.reset(ChatFields.init(), model.form).model
	const answer = state.channels
	if (answer === undefined) return mounted
	const result = "ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)
	return ChatFields.update(
		mounted,
		ChatFields.Message.CompletedFetchChannels({ key: mounted.channels.key ?? "", result }),
		model.form,
	).model
}

const emailOf = (state: DestinationState, model: Dialog.Model): EmailFields.Model => {
	const mounted = EmailFields.reset(EmailFields.init(), model.form).model
	const answer = state.members
	if (answer === undefined) return mounted
	const members =
		"ok" in answer
			? AsyncData.Success({
					data: Arr.map(answer.ok, (member) => ({
						userId: member.userId,
						label: member.name,
						meta: member.name === member.email ? null : member.email,
					})),
				})
			: AsyncData.Failure({ error: answer.failed.message })
	return { ...mounted, members }
}

const linearOf = (state: DestinationState, model: Dialog.Model): LinearFields.Model => {
	const form = model.form
	const linear = state.linear
	const mounted = LinearFields.reset(LinearFields.init(), form).model
	const granted =
		linear?.grants === undefined
			? mounted
			: LinearFields.update(
					mounted,
					LinearFields.Message.CompletedFetchGrants({ grants: linear.grants }),
					form,
				).model
	const status = linear?.status
	const withStatus =
		status === undefined
			? granted
			: LinearFields.update(
					granted,
					LinearFields.Message.CompletedFetchStatus({
						key: granted.status.key ?? "",
						result: "ok" in status ? Result.succeed(status.ok) : Result.fail(status.failed),
					}),
					form,
				).model
	const teams = linear?.teams
	const withTeams =
		teams === undefined
			? withStatus
			: LinearFields.update(
					withStatus,
					LinearFields.Message.CompletedFetchTeams({
						key: withStatus.teams.key ?? "",
						result: "ok" in teams ? Result.succeed(teams.ok) : Result.fail(teams.failed),
					}),
					form,
				).model
	return {
		...withTeams,
		isConnecting: linear?.isConnecting ?? false,
		connectNote: linear?.connectNote ?? null,
	}
}

/** The Foldkit dialog opened on the state's form, with every answer and edit applied. */
export const foldkitModel = (state: DestinationState): Dialog.Model => {
	const opened = Dialog.openNew(Dialog.init(DIALOG_ID), state.form).model
	const base: Dialog.Model = {
		...opened,
		editingId: state.editingId ?? null,
		isProviderLocked: state.isProviderLocked ?? false,
		connectors: state.connectors ?? null,
		form: { ...state.form, ...state.edits },
		isSaving: state.isSaving ?? false,
		brokenLogos: state.brokenLogos ?? [],
		telegramChats: state.telegram?.chats ?? null,
		telegramError: state.telegram?.error ?? null,
		isDetectingChats: state.telegram?.isDetecting ?? false,
	}
	const waiting = Option.getOrUndefined(
		Arr.findFirst(state.connectors ?? [], (entry) => entry.id === state.waitingFor),
	)
	return settledOpen({
		...base,
		chatConnect:
			waiting === undefined ? base.chatConnect : ChatConnect.start(ChatConnect.init(), waiting),
		chat: base.form.type === "chat" ? chatOf(state, base) : base.chat,
		email: base.form.type === "email" ? emailOf(state, base) : base.email,
		linear: base.form.type === "linear" ? linearOf(state, base) : base.linear,
	})
}
