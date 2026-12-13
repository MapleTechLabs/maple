// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The destination dialog's update: provider picks, field edits, the chat and Linear connects, and the save. */
import { Subscription } from "effect/ui"
import type { V2ChatConnector } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import {
	buildDestinationCreateParamsV2,
	buildDestinationUpdateParamsV2,
	chatDestinationForm,
	defaultDestinationForm,
	suggestedDestinationName,
} from "@maple/web-data/alerts/form-utils"
import type { ChatWorkspaceId } from "@maple/primitives"
import { Number as Num, Array as Arr, Option, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as ChatConnect from "../../pages/alerts/model/shared/chat-connect"
import * as ChatConnectStream from "../../pages/alerts/model/shared/chat-connect-stream"
import { connectReturns } from "../../pages/integrations/model/connect-returns"
import { RefreshChatChannels, RefreshChatConnectors, RefreshLinear } from "./data"
import type { DestinationDialogDef } from "./def"
import { channelsOf, labelOf } from "./chat"
import { isFormReady, isValidTelegramToken, toFormState } from "./form"
import {
	ConnectLinear,
	CreateDestination,
	type DestinationDialogModel,
	DestinationDialogEvents as Events,
	DestinationDialogMessage as Msg,
	DetectTelegramChats,
	UpdateDestination,
} from "./messages"

type Impl = Parameters<typeof DestinationDialogDef.make>[0]
type Handlers = Extract<Impl["update"], { readonly ClickedSave: unknown }>
type Step = Parameters<Handlers["ClickedSave"]>[0]

const connectorsOf = ($: Step): ReadonlyArray<V2ChatConnector> =>
	AsyncResult.isSuccess($.queries.connectors) ? $.queries.connectors.value : []

/** A new form for the provider (or chat workspace); per-provider state starts over. */
const withForm = ($: Step, form: DestinationDialogModel["form"]) =>
	$.evolve({
		form,
		memberQuery: "",
		channelQuery: "",
		telegramChats: null,
		telegramError: null,
		isDetectingChats: false,
		linear: { ...$.model.linear, isRecheckingStatus: false, connectNote: null },
	})

/** A chat workspace picked, or just linked in the popup: the form posts to one of its channels. */
const pickChatWorkspace = ($: Step, connector: string, workspaceId: ChatWorkspaceId) =>
	withForm($, chatDestinationForm(connector, workspaceId))

const editForm = ($: Step, patch: Partial<DestinationDialogModel["form"]>) =>
	$.evolve({ form: { ...$.model.form, ...patch } })

const save = ($: Step) => {
	const isEditing = $.props.editingId !== null
	if ($.model.isSaving || !isFormReady($.model.form, isEditing)) return $.model
	const form = toFormState($.model.form)
	if ($.props.editingId !== null)
		return $.evolve({ isSaving: true }).run(
			UpdateDestination.make({ id: $.props.editingId, payload: buildDestinationUpdateParamsV2(form) }),
		)
	const named = Str.trim(form.name).length > 0 ? form : { ...form, name: suggestedDestinationName(form) }
	return $.evolve({ isSaving: true }).run(
		CreateDestination.make({ payload: buildDestinationCreateParamsV2(named) }),
	)
}

/** A step of the workspace connect popup: re-read the connectors, and toast a failure. */
const chatConnectStep = ($: Step, message: ChatConnect.Message) => {
	const step = ChatConnect.update($.model.chatConnect, message)
	const next = $.evolve({ chatConnect: step.model })
	const refetched = step.isRefetching ? next.run(RefreshChatConnectors.make({})) : next
	return Option.match(step.toast, {
		onNone: () => refetched,
		onSome: ({ title, description }) =>
			refetched.emit(Events.Toast({ type: "error", title, description })),
	})
}

const linearRead = ($: Step, patch: Partial<DestinationDialogModel["linear"]>) =>
	$.evolve({ linear: { ...$.model.linear, ...patch } }).run(RefreshLinear.make({}))

const canConnectLinear = ($: Step): boolean => Policy.can($.props.grants, "integrations:manage")

export const destinationUpdate: Handlers = {
	// A save in flight finishes first: its answer closes the dialog.
	RequestedClose: ($) => ($.model.isSaving ? $.model : $.emit(Events.Closed())),
	ClickedProvider: ($, { type }) => withForm($, defaultDestinationForm(type)),
	ClickedChatWorkspace: ($, { connector, workspaceId }) =>
		Option.match(
			Arr.findFirst(
				Arr.flatMap(connectorsOf($), (entry) => entry.workspaces),
				(workspace) => workspace.id === workspaceId,
			),
			{ onNone: () => $.model, onSome: (workspace) => pickChatWorkspace($, connector, workspace.id) },
		),
	ClickedUnlockProvider: ($) => $.evolve({ isProviderLocked: false }),
	ChangedField: ($, { field, value }) => editForm($, { [field]: value }),
	ToggledEnabled: ($) => editForm($, { enabled: !$.model.form.enabled }),
	ClickedDetectChats: ($) =>
		$.model.isDetectingChats || !isValidTelegramToken($.model.form.telegramBotToken)
			? $.model
			: $.evolve({ isDetectingChats: true, telegramChats: null, telegramError: null }).run(
					DetectTelegramChats.make({ botToken: Str.trim($.model.form.telegramBotToken) }),
				),
	// One chat is the common case (the bot was just added to a group): it fills the field.
	SucceededDetectChats: ($, { botToken, chats }) => {
		if (botToken !== Str.trim($.model.form.telegramBotToken)) return $.evolve({ isDetectingChats: false })
		const [only] = chats
		return $.evolve({
			isDetectingChats: false,
			telegramChats: chats,
			form:
				chats.length === 1 && only !== undefined
					? { ...$.model.form, telegramChatId: only.id }
					: $.model.form,
		})
	},
	FailedDetectChats: ($, { botToken, error }) =>
		botToken !== Str.trim($.model.form.telegramBotToken)
			? $.evolve({ isDetectingChats: false })
			: $.evolve({ isDetectingChats: false, telegramError: error }),
	ClickedTelegramChat: ($, { chatId }) => editForm($, { telegramChatId: chatId }),
	ClickedSave: save,
	SucceededSave: ($, { id, isCreate }) =>
		$.evolve({ isSaving: false }).emit(
			isCreate
				? Events.Created({ id })
				: Events.Toast({ type: "success", title: "Destination updated", description: "" }),
			Events.Closed(),
		),
	FailedSave: ($, { message }) =>
		$.evolve({ isSaving: false }).emit(
			Events.Toast({ type: "error", title: "Couldn't save destination", description: message }),
		),
	FailedLoadProviderLogo: ($, { type }) =>
		Arr.contains($.model.brokenLogos, type)
			? $.model
			: $.evolve({ brokenLogos: [...$.model.brokenLogos, type] }),
	ClickedConnectChat: ($, { connector }) =>
		Option.match(
			Arr.findFirst(connectorsOf($), (entry) => entry.id === connector),
			{
				onNone: () => $.model,
				onSome: (found) =>
					ChatConnect.waitingFor($.model.chatConnect) !== null
						? $.model
						: $.evolve({ chatConnect: ChatConnect.start($.model.chatConnect, found) }),
			},
		),
	GotChatConnect: ($, { message }) => chatConnectStep($, message),
	// A workspace just linked becomes the form's, and the popup closes.
	AnsweredConnectors: ($, { connectors }) =>
		Option.match(ChatConnect.linkedOf($.model.chatConnect, connectors), {
			onNone: () => $.model,
			onSome: (linked) =>
				pickChatWorkspace($, linked.connector, linked.id).evolve({
					chatConnect: ChatConnect.finish($.model.chatConnect),
				}),
		}),
	ClickedRefreshChannels: ($) => $.run(RefreshChatChannels.make({})),
	PickedChannel: ($, { label }) =>
		Option.match(
			Arr.findFirst(channelsOf($.queries.channels), (channel) => labelOf(channel) === label),
			{
				onNone: () => $.model,
				onSome: (channel) =>
					$.evolve({
						form: { ...$.model.form, chatChannelId: channel.id, chatChannelName: channel.name },
						channelQuery: label,
					}),
			},
		),
	TypedChannel: ($, { value }) => $.evolve({ channelQuery: value }),
	ChangedMembers: ($, { selected }) =>
		$.evolve({ form: { ...$.model.form, memberUserIds: selected }, memberQuery: "" }),
	TypedMember: ($, { value }) => $.evolve({ memberQuery: value }),
	// The status read chains into the teams when the connection is usable.
	ClickedLinearRetry: ($) => linearRead($, { isRecheckingStatus: false }),
	ClickedLinearConnect: ($) => {
		const linear = $.model.linear
		if (linear.isConnecting || !canConnectLinear($)) return $.model
		const attempt = Num.increment(linear.connectAttempt)
		return $.evolve({
			linear: { ...linear, isConnecting: true, connectAttempt: attempt, connectNote: null },
		}).run(ConnectLinear.make({ attempt }))
	},
	CompletedLinearConnect: ($, { attempt, outcome }) => {
		const linear = $.model.linear
		if (attempt !== linear.connectAttempt) return $.model
		const settled = { isConnecting: false, isRecheckingStatus: false }
		return outcome === "Closed"
			? linearRead($, { ...settled, connectNote: null })
			: $.evolve({ linear: { ...linear, ...settled, connectNote: outcome } })
	},
	ReturnedLinearConnect: ($) =>
		linearRead($, { isConnecting: false, isRecheckingStatus: false, connectNote: null }),
	// A failed teams read may be a grant revoked since: the connection is read again, once.
	FailedLinearTeams: ($) =>
		$.model.linear.isRecheckingStatus ? $.model : linearRead($, { isRecheckingStatus: true }),
	AnsweredLinearStatus: ($) => $.model,
	AnsweredLinearTeams: ($, { teams }) => {
		const form = $.model.form
		const stored = Arr.findFirst(teams, (team) => team.id === form.linearTeamId)
		if (Option.isSome(stored))
			return form.linearTeamName === stored.value.name
				? $.model
				: editForm($, { linearTeamName: stored.value.name })
		// A stored team the workspace no longer lists is dead: cleared, so the picker and Save agree.
		return form.linearTeamId === "" ? $.model : editForm($, { linearTeamId: "", linearTeamName: "" })
	},
	PickedLinearTeam: ($, { value }) =>
		editForm($, {
			linearTeamId: value,
			linearTeamName: Option.getOrElse(
				Option.map(
					Arr.findFirst(
						AsyncResult.isSuccess($.queries.linearTeams) ? $.queries.linearTeams.value : [],
						(team) => team.id === value,
					),
					(team) => team.name,
				),
				() => "",
			),
		}),
}

type ChatConnectDeps = readonly [
	attempt: number | null,
	connector: string | null,
	name: string,
	phase: string,
]

/** One attempt in one phase, as plain Subscription deps. */
const chatConnectDeps = (model: ChatConnect.Model, isOpen: boolean): ChatConnectDeps => {
	const deps = ChatConnectStream.dependenciesOf(model, isOpen)
	return [deps.attempt, deps.connector, deps.name, deps.phase]
}

const fromDeps = ([attempt, connector, name, phase]: ChatConnectDeps): ChatConnectStream.Dependencies =>
	Schema.decodeUnknownSync(ChatConnectStream.Dependencies)({ attempt, connector, name, phase })

/** The connect popup lives with the open dialog; Linear's popup coming back re-reads its connection. */
export const destinationSubscriptions: Impl["subscriptions"] = ($) => [
	Subscription.make(
		"destination-chat-connect",
		chatConnectDeps($.model.chatConnect, $.props.open),
		(deps) =>
			Stream.map(ChatConnectStream.streamOf(fromDeps(deps)), (message) =>
				Msg.GotChatConnect({ message }),
			),
	),
	Subscription.make(
		"destination-linear-return",
		$.props.open && $.model.form.type === "linear",
		(isListening) =>
			isListening
				? Stream.map(connectReturns("linear"), () => Msg.ReturnedLinearConnect())
				: Stream.empty,
	),
]
