// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The destination dialog on fixture reads, for its behaviour tests. */
import { Effect, Layer } from "effect"
import { ListOrgMembers } from "../../queries/oncall"
import {
	ListChatChannels,
	ListChatConnectors,
	ListLinearTeams,
	ReadLinearStatus,
	RefreshChatChannels,
	RefreshChatConnectors,
	RefreshLinear,
} from "./data"
import {
	ConnectLinear,
	CreateDestination,
	type DestinationDialogProps,
	DetectTelegramChats,
	UpdateDestination,
} from "./messages"
import { type Answer, DIALOG_ID, type DestinationState, ENGINEER } from "./states"

const read = <A, E>(answer: Answer<A> | Readonly<{ ok: A }> | Readonly<{ failed: E }>) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

/** The dialog's reads answered as `state` says; every write waits forever. */
export const destinationFixtureLayer = (state: DestinationState) =>
	Layer.mergeAll(
		ListChatConnectors.toLayer(() =>
			state.connectors === undefined ? Effect.never : Effect.succeed(state.connectors),
		),
		ListChatChannels.toLayer(() => read(state.channels)),
		ListOrgMembers.toLayer(() =>
			state.members === undefined
				? Effect.never
				: "ok" in state.members
					? Effect.succeed(state.members.ok)
					: Effect.fail(state.members.failed.message),
		),
		ReadLinearStatus.toLayer(() => read(state.linear?.status)),
		ListLinearTeams.toLayer(() => read(state.linear?.teams)),
		RefreshChatConnectors.toLayer(() => Effect.void),
		RefreshChatChannels.toLayer(() => Effect.void),
		RefreshLinear.toLayer(() => Effect.void),
		DetectTelegramChats.toLayer(() => Effect.never),
		CreateDestination.toLayer(() => Effect.never),
		UpdateDestination.toLayer(() => Effect.never),
		ConnectLinear.toLayer(() => Effect.never),
	)

/** The open dialog's props for `state`. */
export const destinationFixtureProps = (
	state: DestinationState,
	isEmailAvailable = false,
): DestinationDialogProps => ({
	id: DIALOG_ID,
	open: true,
	orgId: "org_test",
	grants: state.linear?.grants ?? state.grants ?? ENGINEER,
	isEmailAvailable,
	form: state.form,
	editingId: state.editingId ?? null,
	isProviderLocked: state.isProviderLocked ?? false,
})
