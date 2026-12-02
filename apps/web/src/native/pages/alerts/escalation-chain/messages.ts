// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The escalation chain editor's messages, and the writes and focus moves that answer with them. */
import { EscalationChainId } from "@maple/domain/http"
import { V2EscalationChainCreateParams } from "@maple/domain/http/v2"
import { Command, Component, UiSchema } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { deleteEscalationChain, saveEscalationChain } from "../../../../page/alerts/shared/escalation-chains"
import { EscalationChainsTag } from "../../../queries/escalation"

export const EscalationChainMessage = UiSchema.TaggedEnum({
	ClickedRetryExisting: {},
	ChangedName: { value: Schema.String },
	ChangedDescription: { value: Schema.String },
	ChangedRepeatCount: { value: Schema.String },
	ChangedWait: { key: Schema.String, value: Schema.String },
	/** The "+" between two cards: a new step at `index`. */
	ClickedInsertStep: { index: Schema.Number },
	/** A step's target picker picked one (`destination:<id>`, `user:<id>`, `schedule:<id>`). */
	PickedStepTarget: { key: Schema.String, value: Schema.String },
	/** A step's actions menu picked one (`up`, `down`, `duplicate`, `remove`). */
	PickedStepAction: { key: Schema.String, value: Schema.String },
	ClickedRemoveTarget: { key: Schema.String, target: Schema.String },
	ClickedSave: {},
	SucceededSaveChain: {},
	FailedSaveChain: { failure: LoadFailure },
	ClickedDelete: {},
	RequestedCloseDeleteDialog: {},
	ClickedConfirmDelete: {},
	SucceededDeleteChain: {},
	FailedDeleteChain: { failure: LoadFailure },
	ClickedCancel: {},
	/** The shell held a navigation while the form has edits. */
	BlockedNavigation: { url: Schema.String },
	RequestedCloseLeaveDialog: {},
	ClickedDiscard: {},
	FailedLoadProviderLogo: { type: Schema.String },
})
export type EscalationChainMessage = typeof EscalationChainMessage.Type
const Msg = EscalationChainMessage

/** Creates the chain, or replaces `editingId`'s fields with the form's. */
export class SaveChain extends Command.Service<SaveChain>()("escalationChains/Save", {
	args: { editingId: Schema.NullOr(EscalationChainId), payload: V2EscalationChainCreateParams },
	success: EscalationChainMessage,
	invalidates: () => [EscalationChainsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ editingId, payload }) =>
					saveEscalationChain(editingId, payload).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: () => Msg.SucceededSaveChain(),
							onFailure: (failure) => Msg.FailedSaveChain({ failure }),
						}),
					),
		),
	)
}

export class DeleteChain extends Command.Service<DeleteChain>()("escalationChains/Delete", {
	args: { chainId: EscalationChainId },
	success: EscalationChainMessage,
	invalidates: () => [EscalationChainsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ chainId }) =>
					deleteEscalationChain(chainId).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: () => Msg.SucceededDeleteChain(),
							onFailure: (failure) => Msg.FailedDeleteChain({ failure }),
						}),
					),
		),
	)
}

/** Moves focus after a step edit, to an element by id once the edit has drawn it. */
export const FocusChainElement = Command.make(
	"FocusEscalationChainElement",
	{ args: { id: Schema.String } },
	({ id }) =>
		Effect.callback<typeof Component.noop>((resume) => {
			const handle = requestAnimationFrame(() => {
				document.getElementById(id)?.focus()
				resume(Effect.succeed(Component.noop))
			})
			return Effect.sync(() => cancelAnimationFrame(handle))
		}),
)
