// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The destination dialog's props, Model, messages, events and the writes it sends. */
import { AlertDestinationId, AlertDestinationType } from "@maple/domain/http"
import {
	V2AlertDestinationCreateParams,
	V2AlertDestinationUpdateParams,
	V2ChatConnector,
	V2TelegramChat,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Command, UiSchema } from "effect/ui"
import { displayError } from "@maple/web-data/lib/error-messages"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schedule, Schema } from "effect"
import * as ChatConnect from "../../pages/alerts/model/shared/chat-connect"
import { currentReturnPath, startConnect } from "../../pages/integrations/model/connect"
import { MapleApiV2Client, MapleInternalApiClient } from "../../platform/api-clients"
import { AlertDestinationsSnapshotTag } from "../../queries/alerts-snapshot"
import { createRequest, DestinationForm, TextField, updateRequest } from "./form"

export const DestinationDialogProps = Schema.Struct({
	/** The dialog's id; its slots and fields are named from fixed ids, as one dialog opens at a time. */
	id: Schema.String,
	open: Schema.Boolean,
	orgId: Schema.String,
	/** The opener's permissions: linking a chat workspace or Linear from here needs `integrations:manage`. */
	grants: Schema.Array(Policy.PermissionName),
	/** Email recipients are workspace members, which need Clerk. */
	isEmailAvailable: Schema.Boolean,
	/** The form it opens on; read at mount (key it per opening). */
	form: DestinationForm,
	/** The destination being edited, `null` for a new one. */
	editingId: Schema.NullOr(AlertDestinationId),
	/** Opened on a provider picked elsewhere: the grid is folded behind "Change". */
	isProviderLocked: Schema.Boolean,
})
export type DestinationDialogProps = typeof DestinationDialogProps.Type

export const LinearConnectNote = Schema.Literals(["Blocked", "Failed"])

export const DestinationDialogModel = Schema.Struct({
	form: DestinationForm,
	isProviderLocked: Schema.Boolean,
	isSaving: Schema.Boolean,
	telegramChats: Schema.NullOr(Schema.Array(V2TelegramChat)),
	telegramError: Schema.NullOr(Schema.String),
	isDetectingChats: Schema.Boolean,
	/** What the members picker's input holds: the list is filtered by name here. */
	memberQuery: Schema.String,
	/** What the channel picker's input holds: the channels are ranked against it. */
	channelQuery: Schema.String,
	/** The workspace connect popup behind the connect tiles. */
	chatConnect: ChatConnect.Model,
	linear: Schema.Struct({
		/** The connect popup is out: the connection is re-read once it closes. */
		isConnecting: Schema.Boolean,
		/** Bumped per connect: an earlier popup never settles this form. */
		connectAttempt: Schema.Number,
		connectNote: Schema.NullOr(LinearConnectNote),
		/** A failed teams read re-checks the connection once, without re-reading the teams after it. */
		isRecheckingStatus: Schema.Boolean,
	}),
	/** Destination types whose brand image failed to load: they draw the monogram. */
	brokenLogos: Schema.Array(Schema.String),
})
export type DestinationDialogModel = typeof DestinationDialogModel.Type

export const DestinationDialogMessage = UiSchema.TaggedEnum({
	RequestedClose: {},
	ClickedProvider: { type: AlertDestinationType },
	ClickedChatWorkspace: { connector: Schema.String, workspaceId: Schema.String },
	ClickedUnlockProvider: {},
	ChangedField: { field: TextField, value: Schema.String },
	ToggledEnabled: {},
	ClickedDetectChats: {},
	/** Keyed by the token it was sent for: a stale answer never fills the form. */
	SucceededDetectChats: { botToken: Schema.String, chats: Schema.Array(V2TelegramChat) },
	FailedDetectChats: { botToken: Schema.String, error: Schema.String },
	ClickedTelegramChat: { chatId: Schema.String },
	ClickedSave: {},
	SucceededSave: { id: AlertDestinationId, isCreate: Schema.Boolean },
	FailedSave: { message: Schema.String },
	FailedLoadProviderLogo: { type: Schema.String },
	ClickedConnectChat: { connector: Schema.String },
	GotChatConnect: { message: ChatConnect.Message },
	AnsweredConnectors: { connectors: Schema.Array(V2ChatConnector) },
	ClickedRefreshChannels: {},
	PickedChannel: { label: Schema.String },
	TypedChannel: { value: Schema.String },
	ChangedMembers: { selected: Schema.Array(Schema.String) },
	TypedMember: { value: Schema.String },
	ClickedLinearRetry: {},
	ClickedLinearConnect: {},
	CompletedLinearConnect: {
		attempt: Schema.Number,
		outcome: Schema.Literals(["Closed", "Blocked", "Failed"]),
	},
	/** The connect popup finished (`connectReturns`), even one whose close was seen early. */
	ReturnedLinearConnect: {},
	AnsweredLinearStatus: {},
	FailedLinearTeams: {},
	AnsweredLinearTeams: { teams: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })) },
	PickedLinearTeam: { value: Schema.String },
})
export type DestinationDialogMessage = typeof DestinationDialogMessage.Type
const Msg = DestinationDialogMessage

export const DestinationDialogEvents = UiSchema.TaggedEnum({
	/** Escape, the backdrop, the close button, Cancel, or a finished save. */
	Closed: {},
	/** A new destination saved: the opener selects it. */
	Created: { id: AlertDestinationId },
	Toast: {
		type: Schema.Literals(["success", "error"]),
		title: Schema.String,
		description: Schema.String,
	},
})
export type DestinationDialogEvents = typeof DestinationDialogEvents.Type

/** The chats a Telegram bot has seen in the last day. */
export class DetectTelegramChats extends Command.Service<DetectTelegramChats>()(
	"destinationDialog/DetectTelegramChats",
	{ args: { botToken: Schema.String }, success: DestinationDialogMessage },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ botToken }) =>
					client.alertDestinations.telegramChats({ payload: { bot_token: botToken } }).pipe(
						Effect.match({
							onSuccess: (result) =>
								Msg.SucceededDetectChats({ botToken, chats: result.chats }),
							onFailure: (error) =>
								Msg.FailedDetectChats({ botToken, error: displayError(error).message }),
						}),
					),
		),
	)
}

export class CreateDestination extends Command.Service<CreateDestination>()("destinationDialog/Create", {
	args: { payload: V2AlertDestinationCreateParams },
	success: DestinationDialogMessage,
	invalidates: () => [AlertDestinationsSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ payload }) =>
					client.alertDestinations.create(createRequest(payload)).pipe(
						Effect.match({
							onSuccess: (created) => Msg.SucceededSave({ id: created.id, isCreate: true }),
							onFailure: (error) => Msg.FailedSave({ message: toLoadFailure(error).message }),
						}),
					),
		),
	)
}

export class UpdateDestination extends Command.Service<UpdateDestination>()("destinationDialog/Update", {
	args: { id: AlertDestinationId, payload: V2AlertDestinationUpdateParams },
	success: DestinationDialogMessage,
	invalidates: () => [AlertDestinationsSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ id, payload }) =>
					client.alertDestinations.update(updateRequest(id, payload)).pipe(
						Effect.match({
							onSuccess: (updated) => Msg.SucceededSave({ id: updated.id, isCreate: false }),
							onFailure: (error) => Msg.FailedSave({ message: toLoadFailure(error).message }),
						}),
					),
		),
	)
}

const LINEAR_WINDOW = "maple-linear-connect"
const LINEAR_FEATURES = "popup,width=520,height=680"
const POPUP_WAIT = "15 minutes"

/**
 * Linear's connect popup: opened in the click, sent to the authorize URL, answering once it
 * closes. A blocked popup is reported, never replaced by navigating this tab (the form would go).
 */
export class ConnectLinear extends Command.Service<ConnectLinear>()("destinationDialog/ConnectLinear", {
	args: { attempt: Schema.Number },
	success: DestinationDialogMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const internal = yield* MapleInternalApiClient
			const v2 = yield* MapleApiV2Client
			return ({ attempt }) =>
				Effect.gen(function* () {
					const popup = yield* Effect.sync(() => window.open("", LINEAR_WINDOW, LINEAR_FEATURES))
					if (popup === null) return Msg.CompletedLinearConnect({ attempt, outcome: "Blocked" })
					const returnTo = yield* currentReturnPath
					const started = yield* Effect.result(startConnect("linear", returnTo))
					if (started._tag === "Failure") {
						yield* Effect.sync(() => popup.close())
						return Msg.CompletedLinearConnect({ attempt, outcome: "Failed" })
					}
					const url = started.success.redirectUrl
					yield* Effect.sync(() => {
						popup.location.href = url
					})
					yield* Effect.sync(() => popup.closed).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("500 millis"),
							until: (isClosed) => isClosed,
						}),
						Effect.timeoutOption(POPUP_WAIT),
					)
					return Msg.CompletedLinearConnect({ attempt, outcome: "Closed" })
				}).pipe(
					Effect.provideService(MapleInternalApiClient, internal),
					Effect.provideService(MapleApiV2Client, v2),
				)
		}),
	)
}

export const destinationWriteLayers = [
	DetectTelegramChats.layer,
	CreateDestination.layer,
	UpdateDestination.layer,
	ConnectLinear.layer,
] as const
