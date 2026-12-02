// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The roll-key dialog: confirm, then the new one-time secret. The owner holds which key it is open
 * for and hears `RequestedClose` and `FailedRoll`; it starts over each time it closes.
 */
import { ApiKeyPublicId, V2ApiKey } from "@maple/domain/http/v2"
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Typography } from "@maple/views/kit/Typography"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { SecretReveal } from "./create-key-view"

export const RollKeyProps = Schema.Struct({
	id: Schema.String,
	/** The key to roll; the dialog is open while it is set. */
	apiKey: Schema.NullOr(V2ApiKey),
})

export const RollKeyModel = Schema.Struct({
	isRolling: Schema.Boolean,
	newSecret: Schema.NullOr(Schema.String),
	isSecretVisible: Schema.Boolean,
})
type RollKeyModel = typeof RollKeyModel.Type

const ENTRY: RollKeyModel = { isRolling: false, newSecret: null, isSecretVisible: false }

export const RollKeyMessage = UiSchema.TaggedEnum({
	RequestedClose: {},
	ClickedRoll: {},
	SucceededRoll: { secret: Schema.String },
	FailedRoll: { description: Schema.String },
	ToggledSecretVisible: {},
})

export const RollKeyEvents = UiSchema.TaggedEnum({
	RequestedClose: {},
	FailedRoll: { description: Schema.String },
})

/** Issues a new secret and revokes the old one; the secret comes back once, in the answer. */
export class RollApiKey extends Command.Service<RollApiKey>()("keys/RollApiKey", {
	args: { id: ApiKeyPublicId },
	success: RollKeyMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.apiKeys.roll({ params: { id } }).pipe(
						Effect.match({
							onSuccess: (rolled) => RollKeyMessage.SucceededRoll({ secret: rolled.secret }),
							onFailure: (error) =>
								RollKeyMessage.FailedRoll({ description: toLoadFailure(error).message }),
						}),
					),
		),
	)
}

type H = Html.H<typeof RollKeyMessage.Type>

const ConfirmContent = (h: H, id: string, name: string, isRolling: boolean) => [
	DialogHeader(h, "dialog").children(
		DialogTitle(h, "dialog", id).children("Roll API key?"),
		DialogDescription(h, "dialog", id).children(
			"A new secret will be issued for",
			" ",
			Typography(h, { tone: "foreground", weight: "medium" }).children(name),
			" and the current key will be revoked immediately. Any integrations using the old key will stop working until you update them with the new one.",
		),
	),
	DialogFooter(h, "dialog").children(
		Button(h, { variant: "outline", isDisabled: isRolling }, ["Cancel"]).on(
			"click",
			RollKeyMessage.RequestedClose(),
		),
		Button(h, { variant: "destructive", isLoading: isRolling }, ["Roll key"]).on(
			"click",
			RollKeyMessage.ClickedRoll(),
		),
	),
]

const RolledContent = (h: H, id: string, secret: string, isVisible: boolean) => [
	DialogHeader(h, "dialog").children(
		DialogTitle(h, "dialog", id).children("API key rolled"),
		DialogDescription(h, "dialog", id).children(
			"A new secret has been issued and the previous key was revoked. Copy your new key now; you won't be able to see it again.",
		),
	),
	DialogPanel(h, "dialog", id).children(
		SecretReveal(h, {
			id: "api-key-rolled-secret",
			secret,
			isVisible,
			onToggle: RollKeyMessage.ToggledSecretVisible(),
		}),
	),
	DialogFooter(h, "dialog").children(
		Button(h, { variant: "outline" }, ["Done"]).on("click", RollKeyMessage.RequestedClose()),
	),
]

export const RollKeyDialog = Html.component({
	name: "RollKeyDialog",
	props: RollKeyProps,
	model: RollKeyModel,
	message: RollKeyMessage,
	events: RollKeyEvents,
}).make({
	init: () => ENTRY,
	update: {
		// A roll in flight cannot be dismissed: the one-time secret would land in a closed dialog.
		RequestedClose: ($) =>
			$.model.isRolling ? $.model : $.set(ENTRY).emit(RollKeyEvents.RequestedClose()),
		ClickedRoll: ($) =>
			$.model.isRolling || $.props.apiKey === null
				? $.model
				: $.evolve({ isRolling: true }).run(RollApiKey.make({ id: $.props.apiKey.id })),
		SucceededRoll: ($, { secret }) => $.evolve({ isRolling: false, newSecret: secret }),
		FailedRoll: ($, { description }) =>
			$.evolve({ isRolling: false }).emit(RollKeyEvents.FailedRoll({ description })),
		ToggledSecretVisible: ($) => $.evolve({ isSecretVisible: (visible) => !visible }),
	},
	view: (h, model) =>
		Dialog(h, {
			key: h.props.id,
			props: { id: h.props.id, kind: "dialog", open: h.props.apiKey !== null, hasTrigger: false },
			onEmit: (event) =>
				event._tag === "RequestedClose" ? RollKeyMessage.RequestedClose() : undefined,
			view: (dialog) =>
				DialogPortal(h, dialog)?.children(
					model.newSecret === null
						? ConfirmContent(h, h.props.id, h.props.apiKey?.name ?? "", model.isRolling)
						: RolledContent(h, h.props.id, model.newSecret, model.isSecretVisible),
				) ?? h.text(""),
		}),
})
